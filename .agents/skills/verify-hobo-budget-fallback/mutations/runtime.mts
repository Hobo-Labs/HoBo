import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	countedReplace,
	pythonRepr,
	REPO_ROOT,
	repoPath,
	say,
	tail,
	vitestFailed,
	vitestIn,
	vitestPassed,
	withScratchPackage,
} from "../../../../scripts/checks/mutation-harness.mts";

const config = fileURLToPath(
	new URL("../models/vitest.config.mts", import.meta.url),
);

const replace = (text: string, before: string, after: string, count = 1) =>
	countedReplace(
		text,
		before,
		after,
		count,
		(found) => `expected ${count} ${pythonRepr(before)}, found ${found}`,
	);

const early = (text: string) =>
	replace(
		text,
		'\t\t\t\tif (\n\t\t\t\t\tbudgetRequiredNow() &&\n\t\t\t\t\t(target.kind !== "local" || !yardUp || !financialManifest)\n\t\t\t\t)\n\t\t\t\t\treturn refuseBudgetFallback();\n',
		"",
	);

const fallback = (text: string) =>
	replace(
		replace(
			early(text),
			"if (budgetRequiredNow()) return refuseBudgetFallback();",
			"",
			5,
		),
		"if (input.budgetRequired()) return refuseBudgetFallback();",
		"",
		4,
	);

const start = (text: string) =>
	["source-after-placement", "source-after-port"].reduce((changed, stage) => {
		const refusal = `return refuseChangedInputs("${stage}");\n`;
		return replace(
			changed,
			`${refusal}\tif (input.budgetRequired()) return refuseBudgetFallback();\n`,
			refusal,
		);
	}, text);

const preview = (text: string) =>
	replace(
		text,
		"\t\t\t\t\tif (budgetRequiredNow()) return refuseBudgetFallback();\n\t\t\t\t\treturn definition === null\n",
		"\t\t\t\t\treturn definition === null\n",
	);

const fallbackTest = "test/local-budget-fallback.test.ts";
const cases: readonly (readonly [
	string,
	(text: string) => string,
	string,
	string,
])[] = [
	[
		"early",
		early,
		"test/hosting-remote-admission.test.ts",
		"cannot bypass a production runtime",
	],
	["fallback", fallback, fallbackTest, "refuses budget-required local fallback"],
	["start", start, fallbackTest, "appears during local placement"],
	["preview", preview, fallbackTest, "introduced while the local preview loads"],
];

await withScratchPackage(
	"hobo-budget-fallback-mutants-",
	repoPath("apps/cli"),
	"hobo",
	async (scratch) => {
		const target = path.join(scratch, "src/broker-up-command.ts");
		const original = readFileSync(target, "utf8");
		const run = (file: string, pattern: string) =>
			vitestIn(
				REPO_ROOT,
				[
					file,
					"--root",
					scratch,
					"--config",
					config,
					"--maxWorkers=1",
					"--no-file-parallelism",
					"-t",
					pattern,
				],
				240_000,
			);
		for (const [name, mutate, file, pattern] of cases) {
			writeFileSync(target, original);
			const control = await run(file, pattern);
			if (!vitestPassed(control))
				throw new Error(
					`${name} control failed: ${tail(control.output, 3000)}`,
				);
			say(`Control passed: ${name}`);
			writeFileSync(target, mutate(original));
			const result = await run(file, pattern);
			if (!vitestFailed(result, file, { assertion: true }))
				throw new Error(
					`${name} expected assertion failure missing: ${tail(result.output, 3000)}`,
				);
			say(`Expected real-code failure: ${name}`);
		}
	},
);
