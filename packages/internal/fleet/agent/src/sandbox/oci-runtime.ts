import { spawn } from "node:child_process";
import { closeSync, openSync, readFileSync, rmSync } from "node:fs";
import { FORWARDER_READY } from "./forwarder.js";
import type { RuntimeFlavor } from "./oci-config.js";

export type ExecIo = Readonly<{
	stdin?: Uint8Array;
	signal: AbortSignal;
	onOutput(chunk: Uint8Array): void;
}>;

export type OciCalls = Readonly<{
	version(): Promise<string>;
	start(id: string, bundle: string): Promise<number>;
	exec(id: string, processFile: string, io: ExecIo): Promise<number>;
	forward(
		id: string,
		bundle: string,
	): Promise<Readonly<{ stop(): Promise<void> }>>;
	remove(id: string): Promise<void>;
}>;

const GRACE_MS = 5_000;
const DRAIN_MS = 500;
const RETRY_MS = 100;
const READY_MS = 60_000;

type Collected = Readonly<{ code: number; stdout: string; stderr: string }>;

function collect(command: string, args: readonly string[]): Promise<Collected> {
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => {
			stdout += String(chunk);
		});
		child.stderr.on("data", (chunk) => {
			stderr += String(chunk);
		});
		child.on("error", reject);
		child.on("close", (code, signal) =>
			resolve({
				code: code ?? (signal === null ? 1 : 128 + 9),
				stdout,
				stderr,
			}),
		);
	});
}

function commandGroup(pidFile: string): number | undefined {
	try {
		const pid = Number(readFileSync(pidFile, "utf8").trim());
		return Number.isInteger(pid) && pid >= 2 ? pid : undefined;
	} catch {
		return undefined;
	}
}

function signalHostGroup(group: number, signal: NodeJS.Signals): boolean {
	if (group < 2) return false;
	try {
		return process.kill(-group, signal);
	} catch {
		return false;
	}
}

export function createOciCalls(
	options: Readonly<{
		binary: string;
		flavor: RuntimeFlavor;
		stateRoot: string;
		globalFlags: readonly string[];
	}>,
): OciCalls {
	const base = [`--root=${options.stateRoot}`, ...options.globalFlags];

	async function remove(id: string): Promise<void> {
		const answer = await collect(options.binary, [
			...base,
			"delete",
			"--force",
			"--",
			id,
		]);
		if (
			answer.code !== 0 &&
			!/does not exist|not found|no such|not exist/iu.test(answer.stderr)
		)
			throw new Error(
				`${options.binary} delete failed (${answer.code}): ${answer.stderr.trim().slice(0, 300)}`,
			);
	}

	async function signalCommand(
		id: string,
		pidFile: string,
		signal: "SIGTERM" | "SIGKILL",
	): Promise<boolean> {
		const group = commandGroup(pidFile);
		if (group === undefined) return false;
		if (options.flavor === "oci") return signalHostGroup(group, signal);
		const args = [...base, "kill", `--pgid=${group}`, "--", id, signal];
		return collect(options.binary, args).then(
			({ code }) => code === 0,
			() => false,
		);
	}

	return {
		async version() {
			const answer = await collect(options.binary, ["--version"]);
			if (answer.code !== 0)
				throw new Error(`${options.binary} --version exited ${answer.code}`);
			return answer.stdout.split("\n")[0] ?? "";
		},
		async start(id, bundle) {
			const pidFile = `${bundle}/init.pid`;
			const logFile = `${bundle}/runtime.log`;
			const log = openSync(logFile, "w", 0o600);
			let code: number;
			try {
				code = await new Promise<number>((resolve, reject) => {
					const child = spawn(
						options.binary,
						[
							...base,
							"run",
							"--detach",
							`--bundle=${bundle}`,
							`--pid-file=${pidFile}`,
							"--",
							id,
						],
						{ stdio: ["ignore", log, log] },
					);
					child.on("error", reject);
					child.on("exit", (exit) => resolve(exit ?? 1));
				});
			} finally {
				closeSync(log);
			}
			if (code !== 0)
				throw new Error(
					`${options.binary} run failed (${code}): ${readFileSync(logFile, "utf8").trim().slice(0, 500)}`,
				);
			const pid = Number(readFileSync(pidFile, "utf8").trim());
			if (!Number.isInteger(pid) || pid <= 0)
				throw new Error(`${options.binary} wrote no init pid`);
			return pid;
		},
		exec(id, processFile, io) {
			const pidFile = `${processFile}.pid`;
			const pidOption =
				options.flavor === "runsc" ? "--internal-pid-file" : "--pid-file";
			return new Promise((resolve, reject) => {
				const child = spawn(
					options.binary,
					[
						...base,
						"exec",
						`--process=${processFile}`,
						`${pidOption}=${pidFile}`,
						"--",
						id,
					],
					{ stdio: ["pipe", "pipe", "pipe"] },
				);
				let running = true;
				let drainUntil = 0;
				let quiet: NodeJS.Timeout | undefined;
				const ended = new Promise<void>((resolveEnded) => {
					child.once("exit", () => resolveEnded());
					child.once("error", () => resolveEnded());
				}).then(() => {
					running = false;
				});
				const endedWithin = async (ms: number): Promise<void> => {
					let timer: NodeJS.Timeout | undefined;
					await Promise.race([
						ended,
						new Promise<void>((elapsed) => {
							timer = setTimeout(elapsed, ms);
						}),
					]);
					clearTimeout(timer);
				};
				const stopCommand = async () => {
					for (const signal of ["SIGTERM", "SIGKILL"] as const) {
						const deadline = performance.now() + GRACE_MS;
						let sent = false;
						while (running && performance.now() < deadline) {
							sent = sent || (await signalCommand(id, pidFile, signal));
							await endedWithin(sent ? deadline - performance.now() : RETRY_MS);
						}
					}
					if (running) child.kill("SIGKILL");
				};
				const abort = () => {
					void stopCommand();
				};
				const release = () => {
					clearTimeout(quiet);
					io.signal.removeEventListener("abort", abort);
					child.stdin.destroy();
					child.stdout.destroy();
					child.stderr.destroy();
					rmSync(pidFile, { force: true });
				};
				const settle = () => {
					release();
					resolve(
						child.exitCode ?? (child.signalCode === "SIGKILL" ? 137 : 143),
					);
				};
				const drain = () => {
					clearTimeout(quiet);
					quiet = setTimeout(() => setImmediate(settle), DRAIN_MS);
				};
				const output = (chunk: Buffer) => {
					io.onOutput(new Uint8Array(chunk));
					if (performance.now() < drainUntil) drain();
				};
				io.signal.addEventListener("abort", abort, { once: true });
				child.stdout.on("data", output);
				child.stderr.on("data", output);
				child.stdin.on("error", () => undefined);
				child.stdin.end(
					io.stdin === undefined ? undefined : Buffer.from(io.stdin),
				);
				child.on("error", (error) => {
					release();
					reject(error);
				});
				child.on("exit", () => {
					drainUntil = performance.now() + GRACE_MS;
					drain();
				});
				child.on("close", settle);
			});
		},
		forward(id, bundle) {
			return new Promise((resolve, reject) => {
				const child = spawn(
					options.binary,
					[...base, "run", `--bundle=${bundle}`, "--", id],
					{ stdio: ["pipe", "pipe", "pipe"] },
				);
				let stderr = "";
				let out = "";
				let settled = false;
				const close = () => {
					child.stdin.destroy();
					child.stdout.destroy();
					child.stderr.destroy();
				};
				const stop = async () => {
					close();
					child.kill("SIGKILL");
					await remove(id);
				};
				const settle = (error?: Error) => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					if (error === undefined) {
						resolve({ stop });
						return;
					}
					close();
					remove(id).then(
						() => reject(error),
						() => reject(error),
					);
				};
				const timer = setTimeout(
					() =>
						settle(
							new Error(
								`the forwarder printed no ready line in ${READY_MS} ms: ${stderr.trim().slice(0, 300)}`,
							),
						),
					READY_MS,
				);
				child.stderr.on("data", (chunk) => {
					stderr += String(chunk);
				});
				child.stdout.on("data", (chunk) => {
					out += String(chunk);
					if (out.includes(FORWARDER_READY)) settle();
				});
				child.stdin.on("error", () => undefined);
				child.on("error", (error) => settle(error));
				child.on("exit", (code) =>
					settle(
						new Error(
							`${options.binary} run of the forwarder exited ${code} before it was ready: ${stderr.trim().slice(0, 300)}`,
						),
					),
				);
			});
		},
		remove,
	};
}
