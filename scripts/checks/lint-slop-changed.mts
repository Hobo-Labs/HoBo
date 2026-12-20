#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import process from "node:process";

import { reachRemedy } from "../lib/base-ref.ts";
import { sanitizeNodeOptions, withoutPackageManager } from "../lib/env.ts";
import {
	defaultLintCacheDir,
	runEngine,
	workingTreeContentIds,
} from "../lib/lint-cache.mts";
import { PACT_FILE, PROVIDER_TEST, slopEngine } from "../lib/lint-engines.mts";
import { dependencyIndex, dependents } from "../lib/lint-graph.mts";

const LINTABLE = /\.(?:[cm]?[jt]s|[jt]sx)$/u;

function git(args: string[]): string | undefined {
	const result = spawnSync("git", args, {
		encoding: "utf8",
		maxBuffer: 32 * 1024 * 1024,
		env: sanitizeNodeOptions(),
	});
	if (result.error || result.status !== 0) return undefined;
	return result.stdout.trim();
}

function changedFiles(staged: boolean, base: string): string[] {
	const diffArgs = [
		"diff",
		"--name-status",
		"--find-renames",
		"-l0",
		"--diff-filter=ACMRD",
	];
	const listed = staged
		? git([...diffArgs, "--cached"])
		: git([...diffArgs, git(["merge-base", base, "HEAD"]) || base, "HEAD"]);
	if (listed === undefined) {
		console.error(
			staged
				? "fail  lint:slop:changed — git could not list the staged files, so nothing was linted."
				: `fail  lint:slop:changed — git could not diff against ${base}, so nothing was linted. ${reachRemedy(base)}`,
		);
		process.exit(2);
	}
	return listed
		.split(/\r?\n/)
		.map((line) => line.split("\t"))
		.flatMap(([status, ...paths]) => {
			if (status === "R100")
				return paths.filter(
					(file, position) =>
						position === 0 || PACT_FILE.test(file) || PROVIDER_TEST.test(file),
				);
			if (status?.startsWith("R")) return paths;
			return [paths.at(-1)];
		})
		.filter((file): file is string => Boolean(file));
}

const args = process.argv.slice(2);
const staged = args.includes("--staged");
const baseFlag = args.find((arg) => arg.startsWith("--base="));
const base =
	baseFlag === undefined ? "HEAD~1" : baseFlag.slice("--base=".length);

function cannotLint(why: string): void {
	console.error(`fail  lint:slop:changed — ${why}`);
}

function oxlintBinary(): string {
	try {
		return withoutPackageManager("pnpm", ["exec", "oxlint"]).command;
	} catch (cause) {
		cannotLint(
			`${cause instanceof Error ? cause.message : String(cause)}, so nothing was linted.`,
		);
		return process.exit(2);
	}
}

function nothingToLint(): never {
	console.log("ok  lint:slop:changed — no changed lintable files.");
	process.exit(0);
}

const touched = changedFiles(staged, base);
if (!touched.some((file) => LINTABLE.test(file) || PACT_FILE.test(file)))
	nothingToLint();
const root = process.cwd();
const contentIds = await workingTreeContentIds(root);
const cacheDir = process.env.HOBO_LINT_CACHE_DIR ?? defaultLintCacheDir(root);
const index = dependencyIndex(root, contentIds, cacheDir);
const affected = touched.some((file) => PACT_FILE.test(file))
	? contentIds.keys()
	: dependents(index.graph(), touched);
const candidates = new Set(touched);
for (const file of affected) if (PROVIDER_TEST.test(file)) candidates.add(file);
const files = [...candidates].filter(
	(file) => LINTABLE.test(file) && contentIds.has(file),
);
if (files.length === 0) nothingToLint();

const run = await runEngine(
	{
		...slopEngine([oxlintBinary()], [...contentIds.keys()]),
		shards: 1,
		batchSize: 8,
	},
	{
		root,
		candidates: files,
		contentIds: index.keys,
		cacheDir,
		prune: false,
	},
);
if (run.unexplained) cannotLint(run.unexplained.trim());
if (run.output) process.stderr.write(run.output.slice(run.unexplained.length));
if (run.failed) {
	console.error(
		`fail  lint:slop:changed — anti-slop/warning findings in changed files (${files.length} file(s) linted, ${files.length - run.linted} from cache).`,
	);
	process.exit(run.unexplained ? 2 : 1);
}
console.log(
	`ok  lint:slop:changed — ${files.length} changed file(s) clean under anti-slop rules.`,
);
