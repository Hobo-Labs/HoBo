import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Repo } from "./dependent-tests.mts";
import { unselectedReads } from "./scripts-test-selection.mts";

const SHOWN = 5;

export type ReadLog = Readonly<{
	file: string;
	vitestSetup: string;
	env: Readonly<Record<string, string>>;
}>;

export function readLogIn(dir: string, root: string): ReadLog {
	const file = join(dir, "reads.log");
	return {
		file,
		vitestSetup: fileURLToPath(
			new URL("../lib/record-reads-vitest.mts", import.meta.url),
		),
		env: {
			NODE_OPTIONS: `--import=${new URL("../lib/record-reads.mts", import.meta.url).href}`,
			HOBO_SCRIPTS_READS: file,
			HOBO_SCRIPTS_READS_ROOT: root,
		},
	};
}

export function loggedReads(file: string): Map<string, Set<string>> {
	const reads = new Map<string, Set<string>>();
	if (!existsSync(file)) return reads;
	for (const line of readFileSync(file, "utf8").split("\n")) {
		const [test, path] = line.split("\t");
		if (!test) continue;
		const paths = reads.get(test) ?? new Set<string>();
		if (path) paths.add(path);
		reads.set(test, paths);
	}
	return reads;
}

export function readFailures(
	log: ReadLog,
	ran: readonly string[],
	repo: Repo,
): string[] {
	const reads = loggedReads(log.file);
	const unrecorded = ran
		.filter((test) => !reads.has(test))
		.map(
			(test) =>
				`${test}: nothing recorded what it reads, so its live inputs are unknown`,
		);
	const undeclared = [...unselectedReads(reads, repo)].map(([test, paths]) =>
		[
			`${test} reads ${paths.length} package file(s) whose change would not select it:`,
			...paths.slice(0, SHOWN).map((path) => `  ${path}`),
			...(paths.length > SHOWN ? [`  and ${paths.length - SHOWN} more`] : []),
			"Use a small fixed tree, or declare the files with readsLiveTree (scripts/lib/live-tree.mts).",
		].join("\n"),
	);
	return [...unrecorded, ...undeclared];
}
