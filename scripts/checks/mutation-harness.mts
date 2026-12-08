import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	cpSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));

export interface ModelMutant {
	label: string;
	model: string;
	invariant: string;
	before?: string;
	after?: string;
	constants?: string;
	config?: string;
}

function mutate(
	text: string,
	label: string,
	before?: string,
	after?: string,
): string {
	if (before === undefined || after === undefined) return text;
	if (text.split(before).length !== 2)
		throw new Error(`${label}: mutation site is not unique`);
	return text.replace(before, () => after);
}

function tlc(
	jar: string,
	cwd: string,
	config: string,
	model: string,
	timeout?: number,
) {
	const result = spawnSync(
		"java",
		[
			"-XX:+UseParallelGC",
			"-cp",
			jar,
			"tlc2.TLC",
			"-workers",
			"1",
			"-config",
			config,
			`${model}.tla`,
		],
		{ cwd, encoding: "utf8", timeout, maxBuffer: 256 * 1024 * 1024 },
	);
	if (result.error) throw result.error;
	return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

function mutantConfig(
	baseline: string,
	constants: string | undefined,
	invariant: string,
): string {
	const lines = constants ? [`CONSTANTS ${constants}`] : [];
	let inConstants = false;
	for (const line of baseline.split("\n")) {
		const stripped = line.trim();
		if (!stripped) continue;
		if (stripped.startsWith("CONSTANT")) {
			inConstants = true;
			continue;
		}
		if (
			stripped.startsWith("SPECIFICATION") ||
			stripped.startsWith("INVARIANT")
		) {
			inConstants = false;
			continue;
		}
		if (!inConstants) lines.push(line);
	}
	return [...lines, "SPECIFICATION Spec", `INVARIANT ${invariant}`, ""].join(
		"\n",
	);
}

export function killModelMutants(
	models: string,
	cases: readonly ModelMutant[],
	options: { baseline?: boolean; timeoutMs?: number } = {},
): void {
	const jar = process.env.TLA2TOOLS;
	if (!jar) throw new Error("TLA2TOOLS must point to the checked TLC jar");
	const scratch = mkdtempSync(path.join(os.tmpdir(), "hobo-model-mutants-"));
	try {
		for (const mutant of cases) {
			const source = readFileSync(
				path.join(models, `${mutant.model}.tla`),
				"utf8",
			);
			const baselineConfig = readFileSync(
				path.join(models, mutant.config ?? `${mutant.model}.cfg`),
				"utf8",
			);
			writeFileSync(path.join(scratch, `${mutant.model}.tla`), source);
			if (options.baseline) {
				writeFileSync(path.join(scratch, "Baseline.cfg"), baselineConfig);
				const baseline = tlc(
					path.resolve(jar),
					scratch,
					"Baseline.cfg",
					mutant.model,
					options.timeoutMs,
				);
				if (
					baseline.status !== 0 ||
					/Invariant [\s\S]* is violated/u.test(baseline.output)
				)
					throw new Error(
						`${mutant.label}: unmutated model failed\n${baseline.output}`,
					);
			}
			writeFileSync(
				path.join(scratch, `${mutant.model}.tla`),
				mutate(source, mutant.label, mutant.before, mutant.after),
			);
			const config = options.baseline
				? mutantConfig(baselineConfig, mutant.constants, mutant.invariant)
				: baselineConfig;
			writeFileSync(path.join(scratch, "Mutant.cfg"), config);
			const result = tlc(
				path.resolve(jar),
				scratch,
				"Mutant.cfg",
				mutant.model,
				options.timeoutMs,
			);
			if (
				result.status === 0 ||
				!result.output.includes(`Invariant ${mutant.invariant} is violated`)
			)
				throw new Error(
					`${mutant.label}: expected ${mutant.invariant} counterexample\n${result.output}`,
				);
			process.stdout.write(
				`Expected counterexample: ${mutant.label} / ${mutant.invariant}\n`,
			);
		}
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

export interface CodeMutant {
	label: string;
	source: string;
	before: string;
	after: string;
	test: string;
	pattern: string;
	killed?: (output: string) => boolean;
}

export function killCodeMutants(options: {
	pkg: string;
	config: string;
	cases: readonly CodeMutant[];
	restore: readonly string[];
	env?: (scratch: string) => Record<string, string>;
	timeoutMs?: number;
}): void {
	const directory = mkdtempSync(path.join(os.tmpdir(), "hobo-code-mutants-"));
	try {
		const scratch = path.join(directory, options.pkg);
		const pkg = path.join(REPO_ROOT, options.pkg);
		mkdirSync(path.dirname(scratch), { recursive: true });
		copyFileSync(
			path.join(REPO_ROOT, "tsconfig.base.json"),
			path.join(directory, "tsconfig.base.json"),
		);
		cpSync(pkg, scratch, {
			recursive: true,
			filter: (file) =>
				!["node_modules", "dist", ".turbo"].includes(path.basename(file)),
		});
		symlinkSync(
			path.join(pkg, "node_modules"),
			path.join(scratch, "node_modules"),
			"dir",
		);
		const env = { ...process.env, ...options.env?.(directory) };
		const sources = [...new Set(options.cases.map((mutant) => mutant.source))];
		const original = new Map(
			sources.map((source) => [
				source,
				readFileSync(path.join(scratch, source), "utf8"),
			]),
		);
		const reset = () => {
			for (const [source, text] of original)
				writeFileSync(path.join(scratch, source), text);
		};
		const vitest = (test: string, pattern: string) => {
			const result = spawnSync(
				process.execPath,
				[
					path.join(REPO_ROOT, "node_modules/vitest/vitest.mjs"),
					"run",
					test,
					"--root",
					scratch,
					"--config",
					options.config,
					"--maxWorkers=1",
					"--no-file-parallelism",
					"--testNamePattern",
					pattern,
				],
				{
					cwd: REPO_ROOT,
					env,
					encoding: "utf8",
					timeout: options.timeoutMs,
					maxBuffer: 256 * 1024 * 1024,
				},
			);
			if (result.error) throw result.error;
			return {
				status: result.status,
				output: `${result.stdout}${result.stderr}`,
			};
		};
		for (const mutant of options.cases) {
			reset();
			const text = original.get(mutant.source) ?? "";
			writeFileSync(
				path.join(scratch, mutant.source),
				mutate(text, mutant.label, mutant.before, mutant.after),
			);
			const result = vitest(mutant.test, mutant.pattern);
			const killed =
				mutant.killed?.(result.output) ??
				result.output.includes(mutant.pattern);
			if (result.status === 0 || !killed)
				throw new Error(
					`${mutant.label}: expected generated counterexample\n${result.output}`,
				);
			process.stdout.write(
				`Expected generated counterexample: ${mutant.label}\n`,
			);
		}
		reset();
		for (const test of options.restore) {
			const result = vitest(test, ".*");
			if (result.status !== 0)
				throw new Error(`restored ${test} failed\n${result.output}`);
			process.stdout.write(`Restored implementation passed: ${test}\n`);
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}
