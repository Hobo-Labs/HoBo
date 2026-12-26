import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

interface OracleReport {
	readonly provisional: boolean;
	readonly results: readonly {
		readonly probeGuard?: boolean;
		readonly outcome: string;
	}[];
}

const npmExecPath = process.env.npm_execpath;
if (!npmExecPath) throw new Error("Run this check with pnpm test:oracles.");
const pnpm = resolve(npmExecPath);

const nodeOptions = [
	process.env.NODE_OPTIONS,
	`--import=${pathToFileURL(join(import.meta.dirname, "oracle-typescript.mts")).href}`,
]
	.filter(Boolean)
	.join(" ");

const args = process.argv.slice(2);
const partitionIndex = args.indexOf("--partition-sources");
const partition = partitionIndex !== -1;
if (partition) args.splice(partitionIndex, 1);
const outIndex = args
	.map((arg) => arg === "--out" || arg.startsWith("--out="))
	.lastIndexOf(true);
let reportDir: string;
if (outIndex === -1) {
	reportDir = mkdtempSync(join(tmpdir(), "hobo-oracles-"));
} else {
	const option = args[outIndex];
	const path = option === "--out" ? args[outIndex + 1] : option?.slice(6);
	if (!path) throw new Error("--out requires a report directory.");
	reportDir = path;
	args.splice(outIndex, option === "--out" ? 2 : 1);
}

function check(runArgs: string[], reportOutput: string): number {
	const output = resolve(reportOutput);
	const scratch = mkdtempSync(join(process.cwd(), ".oracle-tmp-"));
	let run: ReturnType<typeof spawnSync>;
	try {
		run = spawnSync(
			pnpm,
			["exec", "oracle-gaps", ...runArgs, "--out", output],
			{
				stdio: "inherit",
				env: {
					...process.env,
					NODE_OPTIONS: nodeOptions,
					TMPDIR: scratch,
					TEMP: scratch,
					TMP: scratch,
				},
			},
		);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
	if (run.error) throw run.error;
	if (run.status !== 0) return run.status ?? 1;
	if (runArgs.includes("--help")) return 0;
	const report: OracleReport = JSON.parse(
		readFileSync(join(output, "results.json"), "utf8"),
	);
	const passed =
		report.provisional === false &&
		report.results.every(
			(result) => result.probeGuard || result.outcome === "killed",
		);
	if (!passed)
		console.error(
			`Oracle verification failed. See ${join(output, "summary.md")}.`,
		);
	return passed ? 0 : 1;
}

if (!partition) {
	process.exitCode = check(args, reportDir);
} else {
	const sourceIndex = args.indexOf("--source");
	const sources =
		sourceIndex < 0
			? undefined
			: args[sourceIndex + 1]?.split(",").filter(Boolean);
	if (!sources?.length)
		throw new Error(
			"--partition-sources requires --source with one or more paths.",
		);
	mkdirSync(reportDir, { recursive: true });
	let failed = false;
	for (const source of sources) {
		const sourceArgs = [...args];
		sourceArgs[sourceIndex + 1] = source;
		const output = mkdtempSync(join(reportDir, "source-"));
		console.log(`Checking Oracle source ${source}; report ${output}`);
		if (check(sourceArgs, output) !== 0) failed = true;
	}
	process.exitCode = failed ? 1 : 0;
}
