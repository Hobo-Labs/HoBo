import {
	appendFileSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { cacheDirOf, entryHash } from "./turbo-cache-prune.mts";

const DAY_MS = 24 * 60 * 60 * 1000;

export const TEST_CACHE_DIR = join(".turbo", "test-cache");

type Json =
	| string
	| number
	| boolean
	| null
	| readonly Json[]
	| { readonly [key: string]: Json };

const tag = (value: Json | undefined): string =>
	Object.prototype.toString.call(value);

function isObject(
	value: Json | undefined,
): value is { readonly [key: string]: Json } {
	return tag(value) === "[object Object]";
}

function isList(value: Json | undefined): value is readonly Json[] {
	return tag(value) === "[object Array]";
}

function isString(value: Json | undefined): value is string {
	return tag(value) === "[object String]";
}

export function testTaskHashes(summaryJson: string): string[] {
	let summary: Json;
	try {
		summary = JSON.parse(summaryJson);
	} catch {
		return [];
	}
	if (!isObject(summary) || !isList(summary.tasks)) return [];
	return summary.tasks.flatMap((task) =>
		isObject(task) &&
		isString(task.task) &&
		/^test(:|$)/u.test(task.task) &&
		isString(task.hash) &&
		task.hash !== ""
			? [task.hash]
			: [],
	);
}

export type CollectPlan = Readonly<{
	copy: readonly string[];
	expire: readonly string[];
}>;

export function planCollect(input: {
	cacheFiles: readonly string[];
	testCacheFiles: ReadonlyArray<Readonly<{ name: string; mtimeMs: number }>>;
	testHashes: ReadonlySet<string>;
	nowMs: number;
	keepDays: number;
}): CollectPlan {
	const saved = new Set(input.testCacheFiles.map((file) => file.name));
	const cutoff = input.nowMs - input.keepDays * DAY_MS;
	return {
		copy: input.cacheFiles.filter(
			(name) => input.testHashes.has(entryHash(name)) && !saved.has(name),
		),
		expire: input.testCacheFiles
			.filter(
				(file) =>
					file.mtimeMs < cutoff && !input.testHashes.has(entryHash(file.name)),
			)
			.map((file) => file.name),
	};
}

function listDir(dir: string): string[] {
	try {
		return readdirSync(dir);
	} catch {
		return [];
	}
}

function output(save: boolean): void {
	const path = process.env.GITHUB_OUTPUT;
	if (path) appendFileSync(path, `save=${save}\n`);
}

function merge(root: string): void {
	const from = join(root, TEST_CACHE_DIR);
	const into = cacheDirOf(root, process.env);
	mkdirSync(into, { recursive: true });
	let merged = 0;
	for (const name of listDir(from)) {
		const target = join(into, name);
		if (existsSync(target)) continue;
		copyFileSync(join(from, name), target);
		merged += 1;
	}
	console.log(
		`turbo-test-cache: merged ${merged} saved test entries into ${into}`,
	);
}

function collect(root: string): void {
	const runsDir = join(root, ".turbo", "runs");
	const cacheDir = cacheDirOf(root, process.env);
	const testCacheDir = join(root, TEST_CACHE_DIR);
	const testHashes = new Set(
		listDir(runsDir)
			.filter((file) => file.endsWith(".json"))
			.flatMap((file) =>
				testTaskHashes(readFileSync(join(runsDir, file), "utf8")),
			),
	);
	const testCacheFiles = listDir(testCacheDir).map((name) => ({
		name,
		mtimeMs: statSync(join(testCacheDir, name)).mtimeMs,
	}));
	const keepDays = Number(process.env.HOBO_TURBO_TEST_CACHE_KEEP_DAYS ?? "7");
	const plan = planCollect({
		cacheFiles: listDir(cacheDir),
		testCacheFiles,
		testHashes,
		nowMs: Date.now(),
		keepDays: Number.isFinite(keepDays) && keepDays >= 0 ? keepDays : 7,
	});
	mkdirSync(testCacheDir, { recursive: true });
	for (const name of plan.copy)
		copyFileSync(join(cacheDir, name), join(testCacheDir, name));
	for (const name of plan.expire)
		rmSync(join(testCacheDir, name), { force: true });
	output(plan.copy.length > 0 || plan.expire.length > 0);
	console.log(
		`turbo-test-cache: ${testHashes.size} test task hash(es); saved ${plan.copy.length} new entries, expired ${plan.expire.length}, ${testCacheFiles.length - plan.expire.length} kept`,
	);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const [command, root = process.cwd()] = process.argv.slice(2);
	if (command === "merge") merge(root);
	else if (command === "collect") collect(root);
	else {
		console.error("usage: turbo-test-cache.mts merge|collect [root]");
		process.exit(2);
	}
}
