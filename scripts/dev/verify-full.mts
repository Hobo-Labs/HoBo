import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { removeIsolatedWrappers } from "../lib/build-cache.mts";
import { commandForPlatform } from "../lib/env.ts";

export function verificationEnv(
	root: string,
	env: NodeJS.ProcessEnv,
	isolated?: string,
): NodeJS.ProcessEnv {
	const cache = isolated
		? resolve(root, isolated)
		: join(root, "node_modules", ".cache");
	const result: NodeJS.ProcessEnv = {
		...env,
		HOBO_VERIFY_RUNTIME: [process.platform, process.arch, process.version].join(
			"-",
		),
	};
	if (isolated) {
		if (result.TMPDIR) result.TMPDIR = resolve(root, result.TMPDIR);
		result.TURBO_CACHE = "local:rw";
		result.TURBO_CACHE_DIR = join(cache, "turbo");
		result.HOBO_INSTALL_CACHE_DIR = join(cache, "install");
		result.HOBO_LINT_CACHE_DIR = join(cache, "lint");
		result.HOBO_LINT_SEED = "0";
		result.HOBO_BUILD_CACHE_DIR = join(cache, "build");
		result.HOBO_CODEGEN_CACHE_DIR = join(cache, "codegen");
		result.VITEST_FS_MODULE_CACHE_PATH = join(cache, "vitest");
	}
	if (isolated || !result.NODE_COMPILE_CACHE)
		result.NODE_COMPILE_CACHE = join(cache, "node-compile-cache");
	if (isolated || !result.BUN_RUNTIME_TRANSPILER_CACHE_PATH)
		result.BUN_RUNTIME_TRANSPILER_CACHE_PATH = join(cache, "bun");
	return result;
}

function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
	if (!Number.isSafeInteger(pid) || pid < 2)
		throw new Error(`Invalid verification process group ${pid}`);
	try {
		process.kill(-pid, signal);
		return true;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ESRCH")
			return false;
		throw error;
	}
}

async function verify(args: string[]): Promise<number> {
	const benchmark = args.length === 1 && args[0] === "--benchmark";
	const cold = args.length === 1 && args[0] === "--cold";
	if (args.length && !benchmark && !cold)
		throw new Error("Usage: pnpm run verify:full [--cold | --benchmark]");
	const dir =
		cold || benchmark
			? mkdtempSync(resolve(tmpdir(), "hobo-verification-"))
			: undefined;
	let safeToClean = true;
	try {
		const env = verificationEnv(process.cwd(), process.env, dir);
		if (
			!benchmark &&
			process.platform !== "win32" &&
			process.execve &&
			env.PATH
		)
			env.PATH = [join(import.meta.dirname, "verify-bin"), env.PATH].join(
				delimiter,
			);
		const invocation = benchmark
			? commandForPlatform("pnpm", ["run", "verify:full"])
			: { command: process.execPath, args: ["--run", "verify:steps"] };
		for (const phase of benchmark
			? ["cold", "warm"]
			: [cold ? "cold" : "normal"]) {
			const start = performance.now();
			const grouped = dir !== undefined && process.platform !== "win32";
			const child = spawn(invocation.command, invocation.args, {
				env,
				detached: grouped,
				stdio: "inherit",
			});
			const pid = child.pid;
			let interrupted: NodeJS.Signals | undefined;
			let escalation: NodeJS.Timeout | undefined;
			const forward = (signal: NodeJS.Signals) => {
				if (grouped && pid !== undefined) signalGroup(pid, signal);
				else child.kill(signal);
			};
			const interrupt = (signal: NodeJS.Signals) => {
				if (interrupted) return;
				interrupted = signal;
				forward(signal);
				escalation = setTimeout(() => forward("SIGKILL"), 2000).unref();
			};
			process.on("SIGINT", interrupt);
			process.on("SIGTERM", interrupt);
			try {
				await once(child, "close");
				const seconds = ((performance.now() - start) / 1000).toFixed(3);
				const signal = interrupted ?? child.signalCode;
				console.log(
					`verify:full ${phase} ${seconds}s exit=${signal ?? child.exitCode}`,
				);
				if (signal) {
					if (grouped && pid !== undefined) {
						safeToClean = false;
						const deadline = performance.now() + 4000;
						while (signalGroup(pid, 0)) {
							if (performance.now() >= deadline)
								throw new Error(
									`Verification group still active; preserving ${dir}`,
								);
							await delay(25);
						}
						safeToClean = true;
					}
					return 128 + constants.signals[signal];
				}
				if (child.exitCode !== 0) return child.exitCode ?? 1;
			} finally {
				clearTimeout(escalation);
				process.off("SIGINT", interrupt);
				process.off("SIGTERM", interrupt);
			}
		}
		return 0;
	} finally {
		if (dir && safeToClean) {
			try {
				removeIsolatedWrappers(process.cwd(), join(dir, "build"));
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		}
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
	process.exitCode = await verify(
		process.argv.slice(2).filter((arg) => arg !== "--"),
	);
