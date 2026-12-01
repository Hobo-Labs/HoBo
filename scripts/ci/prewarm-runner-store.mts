#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { withFleetPnpmStore } from "./pnpm-install.mts";

export function sharedPnpmStore(
	env: NodeJS.ProcessEnv,
	storeWritable?: (path: string) => boolean,
): string | undefined {
	if (env.HOBO_CI_PNPM_STORE_MOUNTED === "1")
		return env.npm_config_store_dir?.trim() || undefined;
	return withFleetPnpmStore(
		{ ...env, npm_config_store_dir: undefined },
		storeWritable,
	).npm_config_store_dir;
}

export type StoreFetch = (
	args: readonly string[],
	cwd: string,
	env: NodeJS.ProcessEnv,
) => number;

const pnpmFetch: StoreFetch = (args, cwd, env) =>
	spawnSync("pnpm", [...args], { cwd, env, stdio: "inherit" }).status ?? 1;

export type PrewarmOptions = Readonly<{
	env?: NodeJS.ProcessEnv;
	lockfile?: string;
	storeWritable?: (path: string) => boolean;
	fetch?: StoreFetch;
	log?: (line: string) => void;
}>;

export function prewarmRunnerStore(options: PrewarmOptions = {}): number {
	const env = options.env ?? process.env;
	const log = options.log ?? ((line: string) => console.log(line));
	const store = sharedPnpmStore(env, options.storeWritable);
	if (store === undefined) {
		log(
			"runner-store-prewarm: this runner has no shared pnpm store; nothing to prewarm",
		);
		return 0;
	}
	const workdir = mkdtempSync(join(tmpdir(), "hobo-store-prewarm-"));
	try {
		copyFileSync(
			options.lockfile ?? "pnpm-lock.yaml",
			join(workdir, "pnpm-lock.yaml"),
		);
		log(`runner-store-prewarm: fetching the lockfile into ${store}`);
		return (options.fetch ?? pnpmFetch)(
			["fetch", "--frozen-lockfile", "--store-dir", store],
			workdir,
			env,
		);
	} finally {
		rmSync(workdir, { recursive: true, force: true });
	}
}

const invokedPath = process.argv[1];
if (
	invokedPath &&
	import.meta.url === pathToFileURL(resolve(invokedPath)).href
) {
	try {
		process.exitCode = prewarmRunnerStore();
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	}
}
