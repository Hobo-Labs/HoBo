#!/usr/bin/env node
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { z } from "zod";

import { replayOrRun } from "../lib/check-verdict.mts";

const DomainBoundaryReport = z.object({
	checkedFiles: z.array(z.string()),
	checkedModels: z.array(z.string()),
	violations: z.array(
		z.object({
			file: z.string(),
			rule: z.enum([
				"domain-no-raw-io",
				"domain-no-secret-fields",
				"domain-no-host-layer-import",
				"domain-verify-required",
				"domain-story-required",
			]),
			message: z.string(),
		}),
	),
});

const rootArg = process.argv
	.slice(2)
	.find((arg) => arg.startsWith("--root="))
	?.slice("--root=".length);
const rootDir =
	rootArg === undefined || rootArg === ""
		? join(dirname(fileURLToPath(import.meta.url)), "..", "..")
		: resolve(rootArg);

const report = await replayOrRun(
	rootDir,
	"domain-boundaries",
	["node_modules/typescript/package.json"],
	[],
	DomainBoundaryReport,
	async () => {
		const { checkDomainBoundaries } = await import(
			"../lib/domain-boundaries-scan.mts"
		);
		return checkDomainBoundaries(rootDir);
	},
);

if (report.violations.length === 0) {
	console.log(
		`domain-boundaries: ok (${report.checkedFiles.length} file(s), ${report.checkedModels.length} model(s))`,
	);
	process.exit(0);
}
console.error(
	`domain-boundaries: ${report.violations.length} violation(s) found:`,
);
for (const violation of report.violations) {
	console.error(
		`  [${violation.rule}] ${violation.file}: ${violation.message}`,
	);
}
process.exit(1);
