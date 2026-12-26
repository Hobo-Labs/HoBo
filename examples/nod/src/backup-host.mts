import { spawn } from "node:child_process";

import { open, readdir, readFile } from "node:fs/promises";
import { text } from "node:stream/consumers";

export interface HostScript {
	readonly pid: number | undefined;
	readonly finished: Promise<number | null>;
}

export interface BackupHost {
	readonly docker: (...args: string[]) => Promise<string>;
	readonly feed: (input: string, ...args: string[]) => Promise<string>;
	readonly measure: (
		args: readonly string[],
		signal: AbortSignal,
	) => Promise<string>;
	readonly script: (
		args: readonly string[],
		errorsTo: string,
		signal: AbortSignal,
	) => Promise<HostScript>;
	readonly commandLine: (pid: number) => Promise<string>;
}

const status = (child: ReturnType<typeof spawn>) =>
	new Promise<number | null>((resolve, reject) => {
		child.once("error", reject);
		child.once("close", resolve);
	});

const commandMs = 300_000;
const measureMs = 1_800_000;

function killGroup(pid = 0) {
	if (pid < 2) return;
	try {
		process.kill(-pid, "SIGKILL");
	} catch {}
}

async function stopCommand(shell: number | undefined) {
	const parents = await Promise.all(
		(await readdir("/proc"))
			.filter((name) => /^[0-9]+$/u.test(name))
			.map(async (name) => {
				const [stat, command] = await Promise.all(
					["stat", "cmdline"].map((file) =>
						readFile(`/proc/${name}/${file}`, "utf8").catch(() => ""),
					),
				);
				const parent = stat?.slice(stat.lastIndexOf(")") + 2).split(" ")[1];
				return {
					pid: Number(name),
					parent: Number(parent),
					words: command?.split("\0") ?? [],
				};
			}),
	);
	for (const { pid, parent, words } of parents)
		if (parent === shell && !words.includes("stop") && !words.includes("start"))
			try {
				process.kill(pid, "SIGKILL");
			} catch {}
}

export function backupHost(home: string, graceMs = 180_000): BackupHost {
	const options = {
		cwd: home,
		env: {
			PATH: "/usr/local/bin:/usr/bin:/bin",
			HOME: home,
			DOCKER_HOST: "unix:///var/run/docker.sock",
		},
	};
	async function docker(
		args: readonly string[],
		signal: AbortSignal,
		input?: string,
	) {
		const child = spawn("docker", args, {
			...options,
			stdio: ["pipe", "pipe", "ignore"],
			signal,
			killSignal: "SIGKILL",
		});
		child.stdin.on("error", () => undefined);
		child.stdin.end(input);
		const [output, code] = await Promise.all([
			text(child.stdout),
			status(child),
		]).catch((error) => {
			if (signal.reason?.name !== "TimeoutError") throw error;
			throw new Error(
				`docker ${args[0]} did not answer in time. Check that Docker is healthy.`,
				{ cause: error },
			);
		});
		if (code !== 0)
			throw new Error(
				`docker ${args[0]} failed. Check that Docker is running and that your account can use it.`,
			);
		return output.trim();
	}
	return {
		docker: (...args) => docker(args, AbortSignal.timeout(commandMs)),
		measure: (args, signal) =>
			docker(args, AbortSignal.any([signal, AbortSignal.timeout(measureMs)])),
		feed: (input, ...args) =>
			docker(args, AbortSignal.timeout(commandMs), input),
		async script(args, errorsTo, signal) {
			const errors = await open(errorsTo, "wx", 0o600);
			try {
				const child = spawn("sh", args, {
					...options,
					detached: true,
					stdio: ["ignore", "ignore", errors.fd],
				});
				let forced: NodeJS.Timeout | undefined;
				const stop = () => {
					child.kill("SIGTERM");
					void stopCommand(child.pid);
					forced = setTimeout(() => killGroup(child.pid), graceMs);
				};
				signal.addEventListener("abort", stop, { once: true });
				if (signal.aborted) stop();
				const finished = status(child).finally(() => {
					clearTimeout(forced);
					signal.removeEventListener("abort", stop);
				});
				finished.catch(() => undefined);
				return { pid: child.pid, finished };
			} finally {
				await errors.close();
			}
		},
		commandLine: (pid) =>
			readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => ""),
	};
}
