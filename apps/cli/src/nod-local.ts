import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
	chmod,
	lstat,
	mkdir,
	mkdtemp,
	open,
	readFile,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import {
	nodBuildPlan,
	nodServerRequirements,
	verifyNodBuildImage,
} from "@hobo/manifest-recipes";

export class NodError extends Error {}

export type NodRunner = (
	command: "docker" | "git" | "tar",
	args: string[],
	input?: string,
) => Promise<string>;

export function localNodRunner(cwd: string, home: string): NodRunner {
	return (command, args, input) =>
		new Promise((resolve, reject) => {
			const child = spawn(command, args, {
				cwd,
				env: {
					PATH: "/usr/local/bin:/usr/bin:/bin",
					HOME: home,
					DOCKER_HOST: "unix:///var/run/docker.sock",
					DOCKER_CONFIG: join(home, "docker"),
					GIT_NO_REPLACE_OBJECTS: "1",
					GIT_CONFIG_NOSYSTEM: "1",
					GIT_CONFIG_GLOBAL: "/dev/null",
					GIT_TERMINAL_PROMPT: "0",
					COMPOSE_BAKE: "false",
				},
				stdio: ["pipe", "pipe", "ignore"],
				timeout: args[0] === "build" ? 3600000 : 900000,
			});
			let result = "";
			const failed = () =>
				reject(
					new NodError(
						command === "docker"
							? "Docker could not finish. Check local engine access, available space and the pinned images, then retry."
							: "Check that this is the pinned Nod checkout and Git and tar are installed.",
					),
				);
			child.on("error", failed);
			child.stdout.setEncoding("utf8");
			child.stdout.on("data", (part: string) => {
				result += part;
				if (result.length > 1048576) child.kill();
			});
			child.stdin.on("error", failed);
			child.on("close", (code) =>
				code === 0 && result.length <= 1048576
					? resolve(result.trim())
					: failed(),
			);
			child.stdin.end(input);
		});
}

const plan = nodBuildPlan();
export async function verifyNodSource(run: NodRunner) {
	const rev = await run("git", ["rev-parse", "--verify", "HEAD"]);
	if (
		rev !== plan.revision ||
		(await run("git", ["rev-parse", "HEAD^{tree}"])) !== plan.tree
	)
		throw new NodError(
			`Use the official n8n-io/nod checkout at ${plan.revision}. Local edits are excluded.`,
		);
}

export async function requireNodHost(run: NodRunner) {
	const host = await run("docker", [
		"version",
		"--format",
		"{{.Server.Os}}/{{.Server.Arch}} {{.Server.APIVersion}}",
	]);
	const api = /^linux\/amd64 1\.(\d+)$/u.exec(host)?.[1];
	if (
		!api ||
		Number(api) < 48 ||
		!/^v?2\./u.test(await run("docker", ["compose", "version", "--short"]))
	)
		throw new NodError(
			"Use Linux amd64, Docker Engine 28 or newer and Compose v2.",
		);
}

export async function verifyNodTree(root: string) {
	for (const [file, digest] of Object.entries(plan.files)) {
		const path = join(root, file);
		if (
			!(await lstat(path)).isFile() ||
			createHash("sha256")
				.update(await readFile(path))
				.digest("hex") !== digest
		)
			throw new NodError(
				`Unexpected content in Nod’s ${file}. Restore the pinned source before retrying.`,
			);
	}
}

export async function extractNodSource(run: NodRunner, dir: string) {
	const scratch = await mkdtemp(join(dir, "source-"));
	const archive = join(scratch, "nod.tar");
	const path = join(scratch, "app");
	try {
		await mkdir(path, { mode: 0o700 });
		await run("git", [
			"archive",
			"--format=tar",
			`--output=${archive}`,
			plan.revision,
		]);
		await run("tar", [
			"--extract",
			"--file",
			archive,
			"--no-same-owner",
			"--directory",
			path,
		]);
		await verifyNodTree(path);
		return path;
	} catch (error) {
		await rm(scratch, { recursive: true, force: true });
		throw error;
	}
}

export async function acquireNodModel(option: string, dir: string) {
	const { model } = plan;
	const target = join(dir, model.file);
	if (option === "auto" && !(await fileExists(target))) {
		const tmp = await mkdtemp(join(dir, "download-"));
		const path = join(tmp, model.file);
		try {
			const response = await fetch(model.url, {
				signal: AbortSignal.timeout(900000),
			});
			if (
				!response.ok ||
				!response.body ||
				!response.url.startsWith("https://")
			)
				throw new NodError(
					"Could not download the pinned model. Check connectivity or pass a local file.",
				);
			const file = await open(path, "wx", 0o600);
			try {
				let size = 0;
				for await (const bytes of response.body) {
					size += bytes.length;
					if (size > model.bytes)
						throw new NodError(
							"The model download exceeded its verified size.",
						);
					await file.writeFile(bytes);
				}
			} finally {
				await file.close();
			}
			await chmod(path, 0o644);
			await verifyNodModel(path);
			await rename(path, target);
			return target;
		} finally {
			await rm(tmp, { recursive: true, force: true });
		}
	}
	const path = option === "auto" ? target : option;
	await verifyNodModel(path);
	return path;
}

export async function fileExists(path: string) {
	try {
		await stat(path);
		return true;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT")
			return false;
		throw error;
	}
}

async function verifyNodModel(path: string) {
	const file = await lstat(path);
	const digest = createHash("sha256");
	if (file.isFile() && file.size === plan.model.bytes) {
		for await (const data of createReadStream(path)) digest.update(data);
		if (digest.digest("hex") === plan.model.sha256) {
			if (
				(file.mode &
					(file.uid === 1000 ? 0o400 : file.gid === 1000 ? 0o040 : 0o004)) ===
				0
			)
				throw new NodError(
					"The inference container requires read access to this verified model. Choose --model auto or use a file readable by UID 1000.",
				);
			return;
		}
	}
	throw new NodError(`Use verified ${plan.model.file} or choose --model auto.`);
}

export async function nodDependencies(run: NodRunner, local: boolean) {
	const { services } = nodServerRequirements();
	for (const image of [
		services.postgres.image,
		services.runtime.image,
		...(local ? [plan.model.image] : []),
	]) {
		const inspect = () =>
			run("docker", [
				"image",
				"inspect",
				"--format",
				"{{.Os}}/{{.Architecture}} {{.Id}}",
				image,
			]);
		const identity = await inspect().catch(async () => {
			await run("docker", [
				"pull",
				"--quiet",
				"--platform",
				"linux/amd64",
				image,
			]);
			return inspect();
		});
		if (
			!/^linux\/amd64 sha256:[a-f0-9]{64}$/u.test(identity) ||
			(image === plan.model.image &&
				identity !== `linux/amd64 ${plan.model.id}`)
		)
			throw new NodError(
				"An installed dependency has the wrong identity or platform.",
			);
	}
}

export async function nodImages(
	run: NodRunner,
	path: string,
	saved: Partial<Record<"browser" | "server" | "workspace", string>>,
	record: () => Promise<void>,
) {
	for (const { service, dockerfile, tag } of plan.images) {
		const receipt = join(path, "..", `${service}.id`);
		if (!saved[service]) {
			await run("docker", [
				"build",
				"--quiet",
				"--platform",
				"linux/amd64",
				"--file",
				join(path, dockerfile),
				"--label",
				`org.opencontainers.image.revision=${plan.revision}`,
				"--tag",
				tag,
				"--iidfile",
				receipt,
				path,
			]);
		}
		const claimed = saved[service] ?? (await readFile(receipt, "utf8")).trim();
		if (!/^sha256:[a-f0-9]{64}$/u.test(claimed))
			throw new NodError("Invalid Nod image receipt.");
		const inspected = await run("docker", [
			"image",
			"inspect",
			"--format",
			"{{json .}}",
			claimed,
		]);
		const actual = verifyNodBuildImage(service, JSON.parse(inspected));
		if (actual !== claimed)
			throw new NodError(
				"Restore the installed Nod image by its recorded digest.",
			);
		saved[service] = actual;
		await record();
	}
	if (!saved.server || !saved.browser || !saved.workspace)
		throw new NodError("Incomplete Nod image set.");
	return {
		server: saved.server,
		browser: saved.browser,
		workspace: saved.workspace,
	};
}

export async function installNodRuntime(
	root: string,
	dir: string,
	local: boolean,
) {
	const selfHost = join(root, "deployment/self-host");
	const proxy = join(dir, "docker-proxy.mjs");
	const notice = join(dir, "owner.md");
	await writeFile(proxy, await readFile(join(selfHost, "docker-proxy.mjs")));
	await chmod(proxy, 0o644);
	await writeFile(
		notice,
		[
			"# Your private Nod installation",
			"Keep your sign-in token private. It grants full access. People with administrator access to this host may read your data. Stopping the assistant keeps your conversations, files, tasks and browser sessions on disk. Keep a backup of your volumes, images and owner store.",
			local
				? "Your selected model runs on this host. The assistant, browser and workspace are on internal Docker networks. External connections and hosted models need internet access."
				: "Model providers can receive your conversations and charge for use. Review the provider before sharing data. Connected apps, searches and websites can also receive information.",
			"Email signup, feedback, conversation traces and usage sharing are disabled on the server. Review Settings → Privacy & data. Only grant access you intend to use. Disconnect apps and revoke grants with the provider when you finish.",
			"[Nod privacy guide](https://nod.n8n.io/docs/trust/privacy/) · [Nod terms](https://n8n.io/legal/nod-terms-of-use/)",
		].join("\n\n"),
	);
	await chmod(notice, 0o644);
	return {
		notice,
		source: await readFile(join(selfHost, "compose.yaml"), "utf8"),
	};
}
