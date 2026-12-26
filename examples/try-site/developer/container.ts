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

async function docker(...args: readonly string[]) {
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

export function localContainer(spec: ContainerSpec, place: ContainerPlace) {
	const { name, port } = place;
	const label = `hobo.example=${name}`;
	const owned = ["--filter", `label=${label}`];
	const containers = () => docker("ps", "--all", "--quiet", ...owned);
	const volumes = () => docker("volume", "ls", "--quiet", ...owned);

	const create = async () => {
		const image = spec.image(localArchitecture());
		if (!image) throw new Error("No container image is pinned for this CPU.");
		await docker(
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
	};
	const removeContainer = async () => {
		if ((await containers()).length > 0) await docker("rm", "--force", name);
	};
	const remove = async () => {
		await removeContainer();
		const found = await volumes();
		if (found.length > 0) await docker("volume", "rm", ...found);
	};

	return {
		remove,
		removeContainer,
		async start(signal?: AbortSignal) {
			const hasData = (await volumes()).length > 0;
			const undo = hasData ? removeContainer : remove;
			try {
				if (!hasData) await docker("volume", "create", "--label", label, name);
				if ((await containers()).length === 0) await create();
				await docker("start", name);
			} catch (error) {
				await undo();
				signal?.throwIfAborted();
				throw error;
			}
			return { undo, url: spec.url(`127.0.0.1:${port}`) };
		},
		async stop() {
			if ((await containers()).length > 0) await docker("stop", name);
		},
		async isRunning() {
			return (await docker("ps", "--quiet", ...owned)).length > 0;
		},
		async lastLogLines() {
			const { stdout, stderr } = await run("docker", [
				"logs",
				"--tail",
				"5",
				"--",
				name,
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
