import { spawn } from "node:child_process";

const groupLeaderPidBrand: unique symbol = Symbol("GroupLeaderPid");
type GroupLeaderPid = number & { readonly [groupLeaderPidBrand]: true };

function parseGroupLeaderPid(pid: number): GroupLeaderPid {
	if (!Number.isSafeInteger(pid) || pid < 2)
		throw new Error(`refusing to signal process group ${pid}`);
	return pid as GroupLeaderPid;
}

export type DockerRunOptions = Readonly<{
	timeout: number;
	maxBuffer?: number;
	input?: string;
}>;

export type DockerRun = (
	args: readonly string[],
	options: DockerRunOptions,
) => Promise<{ stdout: string }>;

export class DockerProcessError extends Error {
	readonly code: number | null;
	readonly signal: NodeJS.Signals | null;
	constructor(
		message: string,
		code: number | null,
		signal: NodeJS.Signals | null,
	) {
		super(message);
		this.name = "DockerProcessError";
		this.code = code;
		this.signal = signal;
	}
}

function killGroup(leader: GroupLeaderPid | undefined): void {
	if (leader === undefined) return;
	try {
		process.kill(-leader, "SIGKILL");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
	}
}

export function createDockerRun(
	binary: string,
	env: NodeJS.ProcessEnv,
	signal?: AbortSignal,
): DockerRun {
	return (args, options) =>
		new Promise((resolve, reject) => {
			if (signal?.aborted) {
				reject(new DockerProcessError("docker call aborted", null, null));
				return;
			}
			const child = spawn(binary, args, {
				env,
				detached: true,
				stdio: [
					options.input === undefined ? "ignore" : "pipe",
					"pipe",
					"pipe",
				],
			});
			const leader: GroupLeaderPid | undefined =
				child.pid === undefined ? undefined : parseGroupLeaderPid(child.pid);
			const maxBuffer = options.maxBuffer ?? 1024 * 1024;
			const stdout: Buffer[] = [];
			const stderr: Buffer[] = [];
			let stdoutBytes = 0;
			let stderrBytes = 0;
			let failure: string | undefined;
			const stopWith = (reason: string) => {
				failure ??= reason;
				killGroup(leader);
			};
			const timer = setTimeout(
				() => stopWith("docker call timed out"),
				options.timeout,
			);
			const onAbort = () => stopWith("docker call aborted");
			signal?.addEventListener("abort", onAbort, { once: true });
			child.stdout?.on("data", (chunk: Buffer) => {
				stdoutBytes += chunk.length;
				if (stdoutBytes > maxBuffer)
					stopWith("docker output exceeded maxBuffer");
				else stdout.push(chunk);
			});
			child.stderr?.on("data", (chunk: Buffer) => {
				stderrBytes += chunk.length;
				if (stderrBytes <= maxBuffer) stderr.push(chunk);
			});
			const settle = () => {
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
			};
			child.on("error", (error) => {
				settle();
				killGroup(leader);
				reject(error);
			});
			child.on("close", (code, exitSignal) => {
				settle();
				if (failure === undefined && code === 0) {
					resolve({ stdout: Buffer.concat(stdout).toString("utf8") });
					return;
				}
				const detail = Buffer.concat(stderr).toString("utf8").trim();
				reject(
					new DockerProcessError(
						failure ??
							`docker ${args[0] ?? ""} exited ${code ?? exitSignal ?? "abnormally"}${detail ? `: ${detail}` : ""}`,
						failure === undefined ? code : null,
						exitSignal,
					),
				);
			});
			if (options.input !== undefined) {
				child.stdin?.on("error", () => undefined);
				child.stdin?.end(options.input);
			}
		});
}
