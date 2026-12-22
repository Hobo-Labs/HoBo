import { spawnSync } from "node:child_process";
import { z } from "zod";
import { resolveTurboInvoke } from "../ci/turbo-invoke.mts";

import { commandForPlatform, sanitizeNodeOptions } from "./env.ts";
import {
	ROOT_VITEST_SHARDS,
	rootUnitTaskNames,
	rootUnitTestFiles,
	selectShard,
} from "./unit-test-selection.ts";

const dryRunSchema = z.object({
	tasks: z.array(
		z.object({
			taskId: z.string(),
			inputs: z.record(z.string(), z.string()).optional(),
		}),
	),
});

type DryTask = z.infer<typeof dryRunSchema>["tasks"][number];

function shardedFiles(files: string[], count: number): string[] {
	return Array.from({ length: count }, (_, index) =>
		selectShard(files, { index, count }),
	).flat();
}

function shardInputProblems(
	files: string[],
	count: number,
	taskPrefix: string,
	tasks: DryTask[],
): string[] {
	return Array.from({ length: count }, (_, index) => {
		const taskId = `//#${taskPrefix}:${index}`;
		const task = tasks.find((candidate) => candidate.taskId === taskId);
		if (task === undefined)
			return [`${taskId} is missing from the turbo graph`];
		return selectShard(files, { index, count })
			.filter((file) => task.inputs?.[file] === undefined)
			.map((file) => `${file} is missing from ${taskId} inputs`);
	}).flat();
}

export function unitTestCoverageProblems(): string[] {
	const { command, prefix } = resolveTurboInvoke();
	const invocation = commandForPlatform(command, [
		...prefix,
		"run",
		...rootUnitTaskNames,
		"--only",
		"--dry=json",
	]);
	const result = spawnSync(invocation.command, invocation.args, {
		encoding: "utf8",
		shell: false,
		env: sanitizeNodeOptions(),
		maxBuffer: 512 * 1024 * 1024,
	});
	if (result.status !== 0) {
		return [`turbo dry run failed: ${result.stderr || result.error?.message}`];
	}
	const plan = dryRunSchema.parse(JSON.parse(result.stdout));
	const rootFiles = rootUnitTestFiles();
	const coveredFiles = shardedFiles(rootFiles, ROOT_VITEST_SHARDS);
	const coveredSet = new Set(coveredFiles);
	const rootSet = new Set(rootFiles);
	return [
		...rootFiles
			.filter((file) => !coveredSet.has(file))
			.map((file) => `${file} is missing from the new unit set`),
		...coveredFiles
			.filter((file) => !rootSet.has(file))
			.map((file) => `${file} is extra in the new unit set`),
		...(coveredSet.size === coveredFiles.length
			? []
			: ["the new unit set contains duplicate file assignments"]),
		...shardInputProblems(
			rootFiles,
			ROOT_VITEST_SHARDS,
			"test:unit:root",
			plan.tasks,
		),
	];
}
