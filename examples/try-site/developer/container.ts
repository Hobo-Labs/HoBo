import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { PackArchitecture } from "@hobo/packs-framework";

const run = promisify(execFile);

export type ContainerSpec = {
	readonly image: (architecture: PackArchitecture) => string | undefined;
	readonly port: number;
	readonly dataPath: string;
	readonly env: readonly string[];
	readonly command: readonly string[];
	readonly url: (address: string) => string;
};

export type ContainerPlace = {
	readonly name: string;
	readonly port: number;
};

export class DockerFailed extends Error {}

async function runDocker(...args: readonly string[]) {
	const { stdout } = await run("docker", args).catch(
		(error: NodeJS.ErrnoException & { stderr?: string }) => {
			throw new DockerFailed(
				error.code === "ENOENT"
					? "Docker isn’t installed. Install and start it, then try again."
					: `Docker refused: ${error.stderr?.trim() || "no reason given"}`,
			);
		},
	);
	return stdout.split("\n").filter(Boolean);
}

function localArchitecture(): PackArchitecture {
	if (process.arch === "arm64") return "linux/arm64";
	if (process.arch === "x64") return "linux/amd64";
	throw new Error(`No container image is pinned for ${process.arch}.`);
}

export function localContainer(
	spec: ContainerSpec,
	place: ContainerPlace,
	docker = runDocker,
) {
	const { name, port } = place;
	const label = `hobo.example=${name}`;
	const owned = ["--filter", `label=${label}`];
	const containers = async () => {
		const rows = await docker(
			"ps",
			"--all",
			"--no-trunc",
			"--filter",
			`name=${name}`,
			"--format",
			'{{.Names}}\t{{.ID}}\t{{.Label "hobo.example"}}',
		);
		for (const row of rows) {
			const [found, id, owner] = row.split("\t");
			if (found !== name) continue;
			if (!id || owner !== name)
				throw new DockerFailed(
					`Container ${name} belongs to another application.`,
				);
			return [id];
		}
		return [];
	};
	const volumes = async () => {
		const rows = await docker(
			"volume",
			"ls",
			"--filter",
			`name=${name}`,
			"--format",
			'{{.Name}}\t{{.Label "hobo.example"}}',
		);
		for (const row of rows) {
			const [found, owner] = row.split("\t");
			if (found !== name) continue;
			if (owner !== name)
				throw new DockerFailed(
					`Volume ${name} belongs to another application.`,
				);
			return [name];
		}
		return [];
	};

	const create = async () => {
		const image = spec.image(localArchitecture());
		if (!image) throw new Error("No container image is pinned for this CPU.");
		const [id] = await docker(
			"create",
			"--name",
			name,
			"--label",
			label,
			...spec.env.flatMap((entry) => ["--env", entry]),
			"--publish",
			`127.0.0.1:${port}:${spec.port}`,
			"--volume",
			`${name}:${spec.dataPath}`,
			image,
			...spec.command,
		);
		if (!id) throw new DockerFailed(`Docker returned no ID for ${name}.`);
		return id;
	};
	const removeContainer = async () => {
		const [id] = await containers();
		if (id) await docker("rm", "--force", id);
	};
	const remove = async () => {
		const found = await volumes();
		await removeContainer();
		if (found.length > 0) await docker("volume", "rm", ...found);
	};

	return {
		remove,
		removeContainer,
		async start(signal?: AbortSignal) {
			const [existing] = await containers();
			const hasData = (await volumes()).length > 0;
			const undo = hasData ? removeContainer : remove;
			if (!hasData) {
				await docker("volume", "create", "--label", label, name);
				if ((await volumes()).length === 0)
					throw new DockerFailed(`Volume ${name} is missing.`);
			}
			try {
				await docker("start", existing ?? (await create()));
			} catch (error) {
				await undo();
				signal?.throwIfAborted();
				throw error;
			}
			return { undo, url: spec.url(`127.0.0.1:${port}`) };
		},
		async stop() {
			const [id] = await containers();
			if (id) await docker("stop", id);
		},
		async isRunning() {
			return (await docker("ps", "--quiet", ...owned)).length > 0;
		},
		async lastLogLines() {
			const [id] = await containers();
			if (!id) return "";
			const { stdout, stderr } = await run("docker", [
				"logs",
				"--tail",
				"5",
				"--",
				id,
			]);
			return `${stdout}${stderr}`.trim();
		},
		async publishedPorts() {
			const ports = await docker("ps", ...owned, "--format", "{{.Ports}}");
			return ports.flatMap((line) =>
				line.split(", ").filter((entry) => entry.includes("->")),
			);
		},
		async leftovers() {
			return (await Promise.all([containers(), volumes()])).flat();
		},
	};
}
