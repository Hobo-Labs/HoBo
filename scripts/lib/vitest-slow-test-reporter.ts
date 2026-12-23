import { appendFileSync } from "node:fs";
import { relative } from "node:path";
import type { Reporter } from "vitest/node";

const REPORTED_SHARE = 0.5;

type FinishedTest = {
	readonly fullName: string;
	readonly options: { readonly timeout?: number | undefined };
	diagnostic(): { readonly duration: number } | undefined;
};
type FinishedModule = {
	readonly moduleId: string;
	readonly children: { allTests(): Iterable<FinishedTest> };
};

export type SlowTest = Readonly<{
	file: string;
	name: string;
	durationMs: number;
	limitMs: number;
}>;
export type SlowTestRun = Readonly<{
	checked: number;
	slow: readonly SlowTest[];
}>;

export function findSlowTests(modules: readonly FinishedModule[]): SlowTestRun {
	let checked = 0;
	const slow: SlowTest[] = [];
	for (const testModule of modules) {
		for (const test of testModule.children.allTests()) {
			const limitMs = test.options.timeout;
			const durationMs = test.diagnostic()?.duration;
			if (!limitMs || !Number.isFinite(limitMs) || durationMs === undefined)
				continue;
			checked += 1;
			if (durationMs > limitMs * REPORTED_SHARE)
				slow.push({
					file: testModule.moduleId,
					name: test.fullName,
					durationMs,
					limitMs,
				});
		}
	}
	return { checked, slow };
}

const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;
const share = ({ durationMs, limitMs }: SlowTest): number =>
	durationMs / limitMs;
const cell = (text: string): string =>
	text.replaceAll("|", "\\|").replaceAll(/\s+/gu, " ");

export function slowTestSummary(
	runs: readonly SlowTestRun[],
	root: string,
): string {
	const checked = runs.reduce((total, run) => total + run.checked, 0);
	const slow = runs
		.flatMap((run) => run.slow)
		.sort((left, right) => share(right) - share(left));
	const heading = `### Slow tests\n\n${slow.length} of ${checked} timed tests used more than ${REPORTED_SHARE * 100}% of their time limit. This is a warning and fails nothing.`;
	if (slow.length === 0) return heading;
	return [
		heading,
		"",
		"| file | test | time | limit | share |",
		"|---|---|---|---|---|",
		...slow.map(
			(test) =>
				`| ${cell(relative(root, test.file))} | ${cell(test.name)} | ${seconds(test.durationMs)} | ${seconds(test.limitMs)} | ${Math.round(share(test) * 100)}% |`,
		),
	].join("\n");
}

export default class SlowTestReporter implements Reporter {
	onTestRunEnd(modules: readonly FinishedModule[]): void {
		const run = findSlowTests(modules);
		const file = process.env.HOBO_SLOW_TESTS_FILE;
		if (file) appendFileSync(file, `${JSON.stringify(run)}\n`);
		for (const test of run.slow)
			console.warn(
				`slow test: ${relative(process.cwd(), test.file)} > ${test.name} took ${seconds(test.durationMs)} of its ${seconds(test.limitMs)} limit`,
			);
	}
}
