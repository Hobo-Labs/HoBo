import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { readFailures, readLogIn } from "../ci/live-reads.mts";
import { readScriptsRepo } from "../ci/scripts-test-selection.mts";
import { sanitizeNodeOptions } from "../lib/env.ts";
import {
	checkPositiveInteger,
	inputOrDefault,
	readEnvironment,
} from "../lib/input-schemas.mts";
import { isManualVerificationTest } from "../lib/manual-verification-tests.mts";
import { nodeTestArguments } from "../lib/node-test-arguments.ts";
import {
	emptyCategoryMessage,
	isTestCategory,
	selectTests,
	TEST_CATEGORIES,
	type TestRequest,
} from "../lib/test-request.mts";
import {
	gitLsFiles,
	isNodeTestFile,
	readFilesFrom,
	readShard,
	selectShard,
} from "../lib/unit-test-selection.ts";

const args = new Set(process.argv.slice(2));
const quiet = args.has("--quiet");

const categoryArg = process.argv.find((arg) => arg.startsWith("--category="));
const category = categoryArg?.slice("--category=".length) ?? "unit";
const finalValidation = process.argv.includes("--final");
const changedScope = process.argv.includes("--changed");
const runTimeoutMs = inputOrDefault(
	"HOBO_TEST_RUN_TIMEOUT_MS",
	readEnvironment(
		process.env,
		"HOBO_TEST_RUN_TIMEOUT_MS",
		checkPositiveInteger,
		"number",
	),
	600_000,
);
const isAgent =
	process.env.CI_AGENT === "true" ||
	process.env.CODEX === "true" ||
	process.env.CLAUDECODE === "true" ||
	process.env.CURSOR_AGENT === "true";
const broadAgentCategories = new Set(["contract-consumer", "unit"]);

if (!isTestCategory(category)) {
	console.error(`unknown test category: ${category}`);
	process.exit(1);
}

const changedFiles = readFilesFrom(process.argv.slice(2));
const request: TestRequest =
	changedFiles === undefined
		? { scope: "whole", category }
		: { scope: "changed", category, files: changedFiles };
const manualOnly = process.argv.includes("--manual");
const promotion =
	process.argv.includes("--promotion") ||
	(process.env.GITHUB_ACTIONS === "true" && !args.has("--include-manual"));
const categoryFiles = gitLsFiles(TEST_CATEGORIES[category]);
const listedFiles = categoryFiles.filter((file) =>
	manualOnly
		? isManualVerificationTest(file)
		: !promotion || !isManualVerificationTest(file),
);
const nodeTestFiles = new Set(listedFiles.filter(isNodeTestFile));
const isRootTest = (file: string) =>
	file.startsWith("test/") || file.startsWith("scripts/test/");
const deferredNodeTestFiles = [...nodeTestFiles].filter(
	(file) => !isRootTest(file),
);
const selection = selectTests(
	request,
	listedFiles.filter((file) => !nodeTestFiles.has(file) || isRootTest(file)),
);
if (selection.kind === "empty") {
	console.error(
		emptyCategoryMessage(
			category,
			manualOnly ? 0 : categoryFiles.filter(isManualVerificationTest).length,
		),
	);
	process.exit(1);
}
if (selection.kind === "unchanged") {
	console.log(`No changed file is a ${category} test; nothing to run.`);
	process.exit(0);
}
const shard = readShard(process.argv.slice(2));
const inShard = (files: string[]) =>
	shard === undefined ? files : selectShard(files, shard);
const testFiles = inShard(
	selection.files.filter((file) => !nodeTestFiles.has(file)),
);
const rootNodeTestFiles = selection.files.filter((file) =>
	nodeTestFiles.has(file),
);
const shardedRootNodeTestFiles = inShard(rootNodeTestFiles);
if (deferredNodeTestFiles.length > 0) {
	console.log(
		`Skipping ${deferredNodeTestFiles.length} node:test-style file(s) covered by node:test lanes:`,
	);
	for (const file of deferredNodeTestFiles) console.log(`  ${file}`);
}
if (shardedRootNodeTestFiles.length > 0)
	console.log(
		`Running ${shardedRootNodeTestFiles.length} node:test-style file(s) under node --test after Vitest.`,
	);

if (isAgent && broadAgentCategories.has(category) && !finalValidation) {
	throw new Error(
		[
			`Refusing broad test category during agent edit loop: ${category}`,
			"Use:",
			"  pnpm run test:smoke <path>",
			"  pnpm run test:file <path>",
			"  pnpm run test:name <pattern> <path>",
			"  pnpm run test:changed",
			"Pass --final only after the implementation is complete.",
		].join("\n"),
	);
}

if (isAgent && testFiles.length > 3 && !changedScope && !finalValidation) {
	throw new Error(
		`Refusing ${testFiles.length} test files during agent edit loop. Use a targeted file, --changed, or --final.`,
	);
}

if (testFiles.length === 0 && shardedRootNodeTestFiles.length === 0) {
	console.log(
		`This shard holds none of the ${selection.files.length} ${category} test file(s).`,
	);
	process.exit(0);
}

const configDir = mkdtempSync(join(tmpdir(), "hobo-vitest-"));
const configPath = join(configDir, "vitest.config.mjs");
const readLog =
	category === "scripts" ? readLogIn(configDir, process.cwd()) : undefined;
const testEnv = { ...sanitizeNodeOptions(), ...readLog?.env };
const baseConfigUrl = pathToFileURL(
	resolve(process.cwd(), "vitest.config.ts"),
).href;
const maxWorkers = inputOrDefault(
	"HOBO_TEST_MAX_WORKERS",
	readEnvironment(
		process.env,
		"HOBO_TEST_MAX_WORKERS",
		checkPositiveInteger,
		"number",
	),
	inputOrDefault(
		"HOBO_RELEVANT_CHECK_CONCURRENCY",
		readEnvironment(
			process.env,
			"HOBO_RELEVANT_CHECK_CONCURRENCY",
			checkPositiveInteger,
			"number",
		),
		4,
	),
);
const progressReporter = resolve(
	process.cwd(),
	"scripts",
	"lib",
	"vitest-progress-reporter.ts",
);
const baseReporters = quiet
	? '["dot"]'
	: '(baseConfig.test.reporters ?? ["default"])';
writeFileSync(
	configPath,
	`import baseConfig from ${JSON.stringify(baseConfigUrl)};\nexport default { ...baseConfig, test: { ...baseConfig.test, setupFiles: [...(baseConfig.test.setupFiles ?? []), ...${JSON.stringify(readLog ? [readLog.vitestSetup] : [])}], include: ${JSON.stringify(testFiles)}, maxWorkers: ${maxWorkers}, pool: "forks", watch: false, reporters: [...${baseReporters}, ${JSON.stringify(progressReporter)}, "hanging-process"] } };\n`,
);

try {
	let exitCode = 0;
	if (testFiles.length > 0) {
		const vitestEntry = resolve(
			process.cwd(),
			"node_modules",
			"vitest",
			"vitest.mjs",
		);
		const wallStart = Date.now();
		const monotonicStart = performance.now();
		const result = spawnSync(
			process.execPath,
			[
				vitestEntry,
				"run",
				"--root",
				process.cwd(),
				"--config",
				configPath,
				...(quiet ? ["--silent"] : []),
			],
			{
				stdio: "inherit",
				shell: false,
				env: {
					...testEnv,
					HOBO_TEST_MAX_WORKERS: String(maxWorkers),
				},
				timeout: runTimeoutMs,
				killSignal: "SIGKILL",
			},
		);
		if (
			result.error &&
			"code" in result.error &&
			result.error.code === "ETIMEDOUT"
		) {
			console.error(
				`run-tests: vitest exceeded ${runTimeoutMs / 1000}s (HOBO_TEST_RUN_TIMEOUT_MS) and was killed`,
			);
		} else if (result.error) {
			console.error(
				`run-tests: vitest failed to start: ${result.error.message}`,
			);
		}
		if (result.signal) {
			console.error(
				`run-tests: vitest was killed by ${result.signal} (no exit status)`,
			);
		}
		const pausedMs =
			Date.now() - wallStart - (performance.now() - monotonicStart);
		if (pausedMs > 30_000) {
			console.error(
				`run-tests: the wall clock ran ${Math.round(pausedMs / 1000)}s ahead of the monotonic clock; the host was suspended or paused during this run`,
			);
		}
		exitCode = result.status ?? 1;
	}
	if (shardedRootNodeTestFiles.length > 0) {
		const nodeResult = spawnSync(
			process.execPath,
			nodeTestArguments(shardedRootNodeTestFiles, maxWorkers),
			{
				stdio: "inherit",
				shell: false,
				env: testEnv,
				timeout: runTimeoutMs,
				killSignal: "SIGKILL",
			},
		);
		if (nodeResult.error)
			console.error(
				`run-tests: node --test failed: ${nodeResult.error.message}`,
			);
		if (exitCode === 0) exitCode = nodeResult.status ?? 1;
	}
	if (readLog) {
		const failures = readFailures(
			readLog,
			[...testFiles, ...shardedRootNodeTestFiles],
			readScriptsRepo(),
		);
		for (const failure of failures) console.error(`run-tests: ${failure}`);
		if (exitCode === 0 && failures.length > 0) exitCode = 1;
	}
	process.exitCode = exitCode;
} finally {
	rmSync(configDir, { force: true, recursive: true });
}
