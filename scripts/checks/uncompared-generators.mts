import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { isManualVerificationWorkspace } from "../lib/manual-verification-tests.mts";
import { gitLsFiles, rootUnitTestFiles } from "../lib/unit-test-selection.ts";
import { readWorkspaceInventory } from "../lib/workspace-packages.mts";
import { ciTestRuns, runsFile } from "./gated-tests.mts";
import type { LedgerFindings } from "./ledger-findings.mts";
import { ciCallers, reachedCommands } from "./unreached-commands.mts";

type Comparisons = Readonly<
	Record<string, Readonly<{ test: string } | { writesNothingTracked: string }>>
>;
type Generators = Readonly<{
	files: readonly string[];
	commands: readonly string[];
	run: (test: string) => boolean;
}>;

const COMPARE_MODE = /["']--check["']/u;
const WRITES = /\bwriteFile(?:Sync)?\(/u;
const TEST_CODE = /(?:^|\/)(?:test|tests|features)\/|\.(?:test|spec)\./u;
const COMMAND_BREAK = /\n|&&|\|\||[;|]/u;

export const COMPARED_GENERATORS = {
	"packages/internal/providers/ci/gh-actions/scripts/project-schema.ts": {
		test: "packages/internal/providers/ci/gh-actions/test/project-schema.test.ts",
	},
	"packages/internal/providers/ci/gh-actions/scripts/read-api-openapi.ts": {
		test: "packages/internal/providers/ci/gh-actions/test/read-api.test.ts",
	},
	"packages/internal/providers/ci/runner-catalog/scripts/runner-routing-docs.ts":
		{
			test: "packages/internal/providers/ci/runner-catalog/test/runner-routing-docs.test.ts",
		},
	"scripts/ci/codegen-drift.mts": {
		writesNothingTracked:
			"starts the schema generator in its compare mode and writes a cache stamp",
	},
	"scripts/ci/deps-layer-buckets.mts": {
		test: "scripts/test/deps-layer-buckets.test.ts",
	},
	"scripts/ci/error-catalog.mts": {
		test: "scripts/test/error-catalog.test.ts",
	},
	"scripts/ci/fleet-enrollment-scorecard.mts": {
		test: "scripts/test/fleet-enrollment-scorecard.test.ts",
	},
	"scripts/ci/harness-mcp.mts": { test: "scripts/test/harness-mcp.test.ts" },
	"scripts/ci/parity-scorecard.mts": {
		test: "scripts/test/parity-scorecard.test.ts",
	},
	"scripts/ci/plan-replay.mts": {
		writesNothingTracked:
			"replays the test planner over past commits and writes a temporary copy",
	},
	"scripts/lib/deps-build-headroom.mts": {
		writesNothingTracked: "measures free disk space during an image build",
	},
	"scripts/release/cli-sdk-acceptance-child.mts": {
		writesNothingTracked: "calls hobo codegen --check in a temporary project",
	},
} satisfies Comparisons;

export function hasCompareMode(source: string): boolean {
	return COMPARE_MODE.test(source) && WRITES.test(source);
}

export function uncomparedGeneratorFindings(
	{ files, commands, run }: Generators,
	comparisons: Comparisons,
): LedgerFindings {
	const compared = (file: string): boolean =>
		commands.some(
			(command) =>
				command.includes(basename(file)) && /\s--check\b/u.test(command),
		);
	const unstarted = files.filter((file) => !compared(file));
	return {
		refused: unstarted.flatMap((file) => {
			const entry = comparisons[file];
			if (entry === undefined)
				return [`${file}: no change or schedule runs its --check mode`];
			if ("writesNothingTracked" in entry)
				return entry.writesNothingTracked.trim() === ""
					? [`${file}: excepted without a reason`]
					: [];
			return run(entry.test)
				? []
				: [`${file}: no change or schedule runs ${entry.test}`];
		}),
		leftover: Object.keys(comparisons)
			.filter((file) => !unstarted.includes(file))
			.map((file) => `${file}: listed, but it needs no entry`),
	};
}

export function trackedGenerators(
	rootScripts: Readonly<Record<string, string>>,
	callers: readonly string[],
): Generators {
	const read = (file: string) => readFileSync(file, "utf8");
	const files = gitLsFiles(["--", "*.ts", "*.mts", ":!external", ":!patches"]);
	const workspaces = readWorkspaceInventory();
	const tested = workspaces.filter(
		({ dir }) => !isManualVerificationWorkspace(dir),
	);
	const reachedScripts = (
		scripts: Readonly<Record<string, string>>,
		from: readonly string[],
	) => [...reachedCommands(scripts, from)].map((name) => scripts[name] ?? "");
	const runs = ciTestRuns(
		[...callers, ...tested.map(({ name }) => `pnpm --filter ${name} run test`)],
		[{ dir: ".", name: "", scripts: rootScripts }, ...workspaces],
		{ files, read },
	);
	const rootTests = new Set(rootUnitTestFiles());
	const tracked = new Set(files);
	return {
		files: files.filter(
			(file) => !TEST_CODE.test(file) && hasCompareMode(read(file)),
		),
		commands: [
			...callers,
			...reachedScripts(rootScripts, callers),
			...tested.flatMap(({ scripts }) =>
				reachedScripts(scripts, ["pnpm run test"]),
			),
		].flatMap((text) => text.split(COMMAND_BREAK)),
		run: (test) =>
			tracked.has(test) &&
			(rootTests.has(test) || runs.some((run) => runsFile(run, test))),
	};
}

export function trackedUncomparedGeneratorFindings(
	rootScripts: Readonly<Record<string, string>>,
): LedgerFindings {
	return uncomparedGeneratorFindings(
		trackedGenerators(rootScripts, ciCallers({ unattended: true })),
		COMPARED_GENERATORS,
	);
}
