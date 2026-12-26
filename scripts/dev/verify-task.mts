#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { availableParallelism, totalmem } from "node:os";
import { delimiter, join, resolve } from "node:path";

const bin = join(import.meta.dirname, "verify-bin");
type Manifest = {
	name: string;
	version: string;
	scripts?: Record<string, string>;
};

export function taskScript(argv: string[], manifest: Manifest) {
	const [command, task] = argv;
	const scripts = manifest.scripts;
	if (
		argv.length !== 2 ||
		command !== "run" ||
		!task ||
		!scripts ||
		!/^(?:typecheck|build|test(?::(?:schema|unit|contract:(?:consumer|provider)))?)$/u.test(
			task,
		) ||
		scripts[`post${task}`]
	)
		return;
	const pre = scripts[`pre${task}`];
	if (
		pre &&
		!/^node --experimental-strip-types (?:\.\.\/)+scripts\/dev\/ensure-built\.mts$/u.test(
			pre,
		)
	)
		return;
	const script = scripts[task];
	if (
		!script ||
		!/^(?:tsrs (?:--noEmit )?-p tsconfig[\w.-]*\.json|vitest run(?: [\w./=-]+)*)$/u.test(
			script,
		)
	)
		return;
	return { task, script, pre };
}

function findExecutable(directories: string[], name: string) {
	for (const directory of directories) {
		const executable = resolve(directory, name);
		try {
			if (!statSync(executable).isFile()) continue;
			accessSync(executable, constants.X_OK);
			return executable;
		} catch {}
	}
	return undefined;
}

export function cliShards(
	manifest: Manifest,
	task: string,
	cpus = availableParallelism(),
	memory = process.constrainedMemory() || totalmem(),
): string[][] {
	if (
		manifest.name !== "@hobo/cli" ||
		task !== "test" ||
		manifest.scripts?.test !== "vitest run" ||
		cpus < 4 ||
		memory < 16 * 1024 ** 3
	)
		return [];
	return [["1/5"], ["2/5", "3/5", "4/5", "5/5"]];
}

export async function runPhases(
	phases: string[][],
	run: (shards: string[]) => Promise<number>,
) {
	for (const shards of phases) {
		const code = await run(shards);
		if (code !== 0) return code;
	}
	return 0;
}

export async function runShards(executable: string, shards: string[]) {
	const children = shards.map((shard) =>
		spawn(
			executable,
			[
				"run",
				"--config",
				"../../scripts/ci/cli-vitest-shard.config.ts",
				`--shard=${shard}`,
			],
			{ stdio: "inherit" },
		),
	);
	let interrupted = false;
	const interrupt = () => {
		interrupted = true;
		for (const child of children)
			if (child.exitCode === null) child.kill("SIGTERM");
	};
	process.once("SIGTERM", interrupt);
	process.once("SIGINT", interrupt);
	try {
		const codes = await Promise.all(
			children.map(
				(child) =>
					new Promise<number>((resolve) => {
						child.once("error", (error) => {
							console.error(error);
							resolve(1);
						});
						child.once("close", (code) => resolve(code ?? 1));
					}),
			),
		);
		return codes.find((code) => code !== 0) ?? (interrupted ? 1 : 0);
	} finally {
		process.off("SIGTERM", interrupt);
		process.off("SIGINT", interrupt);
	}
}

async function invoke(argv: string[]) {
	const env = process.env;
	if (!process.execve)
		throw new Error("Verification task dispatch needs process.execve");
	const path = (env.PATH ?? "")
		.split(delimiter)
		.filter((dir) => resolve(dir) !== bin);
	env.PATH = path.join(delimiter);
	if (env.TURBO_HASH && argv[0] === "run") {
		const file = resolve("package.json");
		const manifest: Manifest = JSON.parse(readFileSync(file, "utf8"));
		const direct = taskScript(argv, manifest);
		const bins = [
			resolve("node_modules/.bin"),
			resolve(import.meta.dirname, "../../node_modules/.bin"),
		];
		const command = direct?.script.startsWith("tsrs ") ? "tsrs" : "vitest";
		const executable = findExecutable(bins, command);
		if (direct && executable) {
			env.PATH = [...bins, ...path].join(delimiter);
			Object.assign(env, {
				INIT_CWD: process.cwd(),
				npm_package_json: file,
				npm_package_name: manifest.name,
				npm_package_version: manifest.version,
				npm_lifecycle_event: direct.task,
				npm_lifecycle_script: direct.script,
			});
			if (direct.pre) {
				const pre = `pre${direct.task}`;
				const result = spawnSync(
					process.execPath,
					direct.pre.split(" ").slice(1),
					{
						stdio: "inherit",
						env: {
							...env,
							npm_lifecycle_event: pre,
							npm_lifecycle_script: direct.pre,
						},
					},
				);
				if (result.error) throw result.error;
				if (result.status !== 0) process.exit(result.status ?? 1);
			}
			const phases = cliShards(manifest, direct.task);
			if (phases.length) {
				process.exitCode = await runPhases(phases, (shards) =>
					runShards(executable, shards),
				);
				return;
			}
			process.execve(
				executable,
				[executable, ...direct.script.split(" ").slice(1)],
				env,
			);
		}
	}
	const pnpm = findExecutable(path, "pnpm");
	if (!pnpm) throw new Error("Cannot find pnpm on PATH");
	process.execve(pnpm, [pnpm, ...argv], env);
}

if (import.meta.main) await invoke(process.argv.slice(2));
