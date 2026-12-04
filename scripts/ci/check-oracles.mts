// Oracles also exits successfully for provisional reports and reports with gaps.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

interface OracleReport {
	readonly provisional: boolean;
	readonly results: readonly {
		readonly probeGuard?: boolean;
		readonly outcome: string;
	}[];
}

const pnpm = process.env.npm_execpath;
if (!pnpm) throw new Error("Run this check with pnpm test:oracles.");

const args = process.argv.slice(2);
const outIndex = args.findLastIndex(
	(arg) => arg === "--out" || arg.startsWith("--out="),
);
let reportDir: string;
if (outIndex === -1) {
	reportDir = mkdtempSync(join(tmpdir(), "hobo-oracles-"));
	args.push("--out", reportDir);
} else {
	const option = args[outIndex];
	const path = option === "--out" ? args[outIndex + 1] : option?.slice(6);
	if (!path) throw new Error("--out requires a report directory.");
	reportDir = path;
}

const run = spawnSync(
	process.execPath,
	[pnpm, "exec", "oracle-gaps", ...args],
	{
		stdio: "inherit",
	},
);
if (run.error) throw run.error;
if (run.status !== 0) {
	process.exitCode = run.status ?? 1;
} else if (!args.includes("--help")) {
	const report: OracleReport = JSON.parse(
		readFileSync(join(reportDir, "results.json"), "utf8"),
	);
	const passed =
		report.provisional === false &&
		report.results.every(
			(result) => result.probeGuard || result.outcome === "killed",
		);
	if (!passed) {
		console.error(
			`Oracle verification failed. See ${join(reportDir, "summary.md")}.`,
		);
		process.exitCode = 1;
	}
}
