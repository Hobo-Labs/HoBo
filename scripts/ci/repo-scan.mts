#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import {
	REPO_SCAN_NODE_TESTS,
	REPO_SCAN_VITEST_TESTS,
} from "../lib/repo-scan-tests.ts";

export type RepoScans = Readonly<{
	vitest: readonly string[];
	node: readonly string[];
}>;

export function repoScanFailures(cwd: string, scans: RepoScans): string[] {
	const tests = [...scans.vitest, ...scans.node];
	if (tests.length === 0) return ["no whole-tree test is listed"];
	const missing = tests.filter((test) => !existsSync(join(cwd, test)));
	if (missing.length > 0)
		return missing.map((test) => `${test} is listed but missing`);
	const commands = [
		{
			command: "pnpm",
			args: ["exec", "vitest", "run"],
			files: scans.vitest,
		},
		{ command: process.execPath, args: ["--test"], files: scans.node },
	];
	const { NODE_TEST_CONTEXT: _, ...env } = process.env;
	return commands
		.filter(({ files }) => files.length > 0)
		.flatMap(({ command, args, files }) => {
			const run = spawnSync(command, [...args, ...files], {
				cwd,
				env,
				stdio: "inherit",
			});
			return run.status === 0
				? []
				: [
						`${files.join(", ")} failed: ${run.error?.message ?? `exit ${run.status ?? run.signal}`}`,
					];
		});
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	const failures = repoScanFailures(process.cwd(), {
		vitest: REPO_SCAN_VITEST_TESTS,
		node: REPO_SCAN_NODE_TESTS,
	});
	for (const failure of failures)
		console.log(`::error title=Whole-tree test::${failure}`);
	if (failures.length > 0) process.exitCode = 1;
}
