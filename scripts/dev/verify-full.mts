import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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
	const result = { ...env };
	if (isolated) {
		if (result.TMPDIR) result.TMPDIR = resolve(root, result.TMPDIR);
		result.TURBO_CACHE = "local:rw";
		result.TURBO_CACHE_DIR = join(cache, "turbo");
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

function verify(args: string[]): number {
	const benchmark = args.length === 1 && args[0] === "--benchmark";
	const cold = args.length === 1 && args[0] === "--cold";
	if (args.length && !benchmark && !cold)
		throw new Error("Usage: pnpm run verify:full [--cold | --benchmark]");
	const dir =
		cold || benchmark
			? mkdtempSync(resolve(tmpdir(), "hobo-verification-"))
			: undefined;
	try {
		const env = verificationEnv(process.cwd(), process.env, dir);
		const invocation = benchmark
			? commandForPlatform("pnpm", ["run", "verify:full"])
			: { command: process.execPath, args: ["--run", "verify:steps"] };
		for (const phase of benchmark
			? ["cold", "warm"]
			: [cold ? "cold" : "normal"]) {
			const start = performance.now();
			const result = spawnSync(invocation.command, invocation.args, {
				env,
				stdio: "inherit",
			});
			const seconds = ((performance.now() - start) / 1000).toFixed(3);
			console.log(
				`verify:full ${phase} ${seconds}s exit=${result.status ?? result.signal}`,
			);
			if (result.error) throw result.error;
			if (result.status !== 0) return result.status ?? 1;
		}
		return 0;
	} finally {
		if (dir) {
			try {
				removeIsolatedWrappers(process.cwd(), join(dir, "build"));
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		}
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
	process.exitCode = verify(
		process.argv.slice(2).filter((arg) => arg !== "--"),
	);
