import { spawn } from "node:child_process";
import {
	mkdir,
	readdir,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import type { HarnessV2NetworkSandboxSession } from "@ai-sdk/harness";
import {
	createTextOutputCapture,
	extractLines,
	type Experimental_SandboxProcess as SandboxProcess,
	type Experimental_SandboxSession as SandboxSession,
	type Experimental_SandboxSpawnOptions as SpawnOptions,
	type Experimental_SandboxSpawnOptionsWithStdin as SpawnWithInput,
	type Experimental_SandboxSpawnOptionsWithoutStdin as SpawnWithoutInput,
	type Experimental_WritableSandboxProcess as WritableProcess,
} from "@ai-sdk/provider-utils";

async function orNull<T>(task: Promise<T>): Promise<T | null> {
	try {
		return await task;
	} catch (error) {
		if (
			error instanceof Error &&
			"code" in error &&
			(error.code === "ENOENT" || error.code === "ENOTDIR")
		)
			return null;
		throw error;
	}
}

const kindOf = (entry: {
	isFile(): boolean;
	isDirectory(): boolean;
}): "file" | "directory" | "other" =>
	entry.isFile() ? "file" : entry.isDirectory() ? "directory" : "other";

export function linuxSandbox(
	id: string,
	root: string,
): HarnessV2NetworkSandboxSession {
	const at = (path: string) => resolve(root, path);
	function launch(options: SpawnOptions) {
		options.abortSignal?.throwIfAborted();
		const child = spawn("bash", ["-c", "--", options.command], {
			cwd: at(options.workingDirectory ?? "."),
			env: { ...process.env, ...options.env },
			detached: true,
			stdio: ["pipe", "pipe", "pipe"],
		});
		let closed = false;
		let settle: (code: number | null) => void = () => {};
		const kill = () => {
			if (child.pid === undefined || closed) return;
			try {
				process.kill(-child.pid, "SIGKILL");
			} catch {
				child.kill("SIGKILL");
			}
			settle(child.exitCode);
		};
		options.abortSignal?.addEventListener("abort", kill, { once: true });
		const exited = new Promise<{ exitCode: number }>((done, fail) => {
			child.once("error", fail);
			settle = (code) => {
				closed = true;
				options.abortSignal?.removeEventListener("abort", kill);
				done({ exitCode: code ?? 137 });
			};
			child.once("close", settle);
		});
		exited.catch(() => undefined);
		if (!options.stdin) child.stdin.end();
		return { child, kill, exited };
	}
	function spawnProcess(options: SpawnWithInput): Promise<WritableProcess>;
	function spawnProcess(options: SpawnWithoutInput): Promise<SandboxProcess>;
	function spawnProcess(
		options: SpawnOptions,
	): Promise<SandboxProcess | WritableProcess>;
	async function spawnProcess(
		options: SpawnOptions,
	): Promise<SandboxProcess | WritableProcess> {
		const { child, kill, exited } = launch(options);
		const running = {
			pid: child.pid,
			stdout: Readable.toWeb(child.stdout),
			stderr: Readable.toWeb(child.stderr),
			wait: () => exited,
			kill: async () => kill(),
		};
		return options.stdin
			? { ...running, stdin: Writable.toWeb(child.stdin) }
			: running;
	}
	const readBinaryFile: SandboxSession["readBinaryFile"] = async ({ path }) =>
		orNull(readFile(at(path)).then((bytes) => new Uint8Array(bytes)));
	const writeBinaryFile: SandboxSession["writeBinaryFile"] = async ({
		path,
		content,
	}) => {
		await mkdir(dirname(at(path)), { recursive: true });
		await writeFile(at(path), content);
	};
	const session: SandboxSession = {
		description: `Debian Linux inside the visitor's browser tab. Working directory: ${root}. There is no internet access.`,
		readBinaryFile,
		writeBinaryFile,
		async readFile(options) {
			const bytes = await readBinaryFile(options);
			return bytes && new Blob([bytes.slice()]).stream();
		},
		async readTextFile({ startLine, endLine, encoding, ...options }) {
			const bytes = await readBinaryFile(options);
			return (
				bytes &&
				extractLines({
					text: new TextDecoder(encoding).decode(bytes),
					startLine,
					endLine,
				})
			);
		},
		async writeFile({ content, ...options }) {
			const bytes = new Uint8Array(await new Response(content).arrayBuffer());
			await writeBinaryFile({ ...options, content: bytes });
		},
		async writeTextFile({ content, encoding: _encoding, ...options }) {
			await writeBinaryFile({
				...options,
				content: new TextEncoder().encode(content),
			});
		},
		async stat({ path }) {
			const found = await orNull(stat(at(path)));
			return found && { type: kindOf(found), size: found.size };
		},
		async listDirectory({ path }) {
			const found = await orNull(readdir(at(path), { withFileTypes: true }));
			return (
				found?.map((entry) => ({
					name: entry.name,
					type: entry.isSymbolicLink() ? "symlink" : kindOf(entry),
				})) ?? null
			);
		},
		async deleteFile({ path }) {
			if (!(await orNull(stat(at(path))))) return false;
			await rm(at(path));
			return true;
		},
		spawn: spawnProcess,
		async run(options) {
			const maxLength = options.maxOutputLength ?? 1_000_000;
			const stdout = createTextOutputCapture({ maxLength });
			const stderr = createTextOutputCapture({ maxLength });
			const { child, exited } = launch(options);
			child.stdout
				.setEncoding("utf8")
				.on("data", (text) => stdout.append(text));
			child.stderr
				.setEncoding("utf8")
				.on("data", (text) => stderr.append(text));
			const { exitCode } = await exited;
			options.abortSignal?.throwIfAborted();
			return {
				exitCode,
				stdout: stdout.text,
				stderr: stderr.text,
				stdoutLength: stdout.length,
				stderrLength: stderr.length,
			};
		},
	};
	const unreachable = () =>
		Promise.reject(new Error("This Linux does not expose ports."));
	return {
		...session,
		id,
		defaultWorkingDirectory: root,
		ports: [],
		getPortEndpoint: unreachable,
		getPortUrl: unreachable,
		stop: async () => undefined,
		destroy: async () => undefined,
		restricted: () => session,
	};
}
