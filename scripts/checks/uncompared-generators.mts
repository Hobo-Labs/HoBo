import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { isManualVerificationWorkspace } from "../lib/manual-verification-tests.mts";
import { gitLsFiles, rootUnitTestFiles } from "../lib/unit-test-selection.ts";
import { readWorkspaceInventory } from "../lib/workspace-packages.mts";
import { shellCommands } from "./empty-test-commands.mts";
import { ciTestRuns, runsFile } from "./gated-tests.mts";
import type { LedgerFindings } from "./ledger-findings.mts";
import { ciCallers } from "./unreached-commands.mts";

type Comparisons = Readonly<
	Record<string, Readonly<{ test: string } | { writesNothingTracked: string }>>
>;
type Generators = Readonly<{
	files: readonly string[];
	compared: ReadonlySet<string>;
	run: (test: string) => boolean;
}>;

const COMPARE_MODE = /["']--check["']/u;
const WRITES = /\bwriteFile(?:Sync)?\(/u;
const TEST_CODE = /(?:^|\/)(?:test|tests|features)\/|\.(?:test|spec)\./u;
const SHELL_LITERAL_OR_COMMENT =
	/"(?:\\[\s\S]|[^"\\])*"|'[^']*'|\\[\s\S]|(?<![^\s;|&()])#.*/gu;
const NODE_VALUE =
	/^(?:--conditions|-C|--import|--require|-r|--loader|--experimental-loader)(?:=|$)/u;
const NODE_FLAG =
	/^--(?:experimental-strip-types|experimental-transform-types|no-warnings|enable-source-maps)$/u;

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

function checkedScript(words: readonly string[]): string | undefined {
	if (words[0] !== "node") return undefined;
	let i = 1;
	while (words[i]?.startsWith("-")) {
		const flag = words[i] ?? "";
		if (NODE_VALUE.test(flag)) i += flag.includes("=") ? 1 : 2;
		else if (NODE_FLAG.test(flag)) i += 1;
		else return undefined;
	}
	return words.includes("--check", i + 1) ? words[i] : undefined;
}

function scriptNames(words: readonly string[]): string[] {
	const [program = "", verb = "", name = ""] = words;
	if (program === "pnpm") return [verb === "run" ? name : verb];
	if (
		(program === "npm" && verb === "run") ||
		(program === "node" && verb === "--run")
	)
		return [name];
	if (program === "node" && verb === "scripts/dev/verify-checks.mts")
		return words.slice(2);
	if (program === "turbo" && verb === "run") {
		const end = words.indexOf("--");
		const tasks = end < 0 ? words : words.slice(0, end);
		return tasks
			.filter((task) => task.startsWith("//#"))
			.map((task) => task.slice(3));
	}
	return program.startsWith("//#") ? [program.slice(3)] : [];
}

function generatorCommands(text: string, home: string) {
	const lines = text
		.replace(SHELL_LITERAL_OR_COMMENT, (token) => {
			if (token.startsWith("#") || token === "\\\n") return "";
			return /[\\\n]/u.test(token) ? '" "' : token;
		})
		.split("\n");
	return lines.flatMap((line) =>
		shellCommands(line.replace(/^\s*(?:-\s+)?run:\s+/u, ""), home),
	);
}

function unwrapGenerator(dir: string, words: readonly string[]) {
	while (/^[A-Za-z_]\w*=/u.test(words[0] ?? "")) words = words.slice(1);
	if (words[0] === "timeout") words = words.slice(2);
	if (words[0] === "sh" && words[1]?.endsWith("with-pinned-node.sh"))
		words = words.slice(2);
	if (
		words[0] === "pnpm" &&
		(words[1] === "--dir" || words[1] === "-C") &&
		words[3] === "exec"
	)
		return { dir: posix.join(dir, words[2] ?? "."), words: words.slice(4) };
	if (words[0] === "pnpm" && words[1] === "exec") words = words.slice(2);
	return { dir, words };
}

export function comparedGenerators(
	scripts: Readonly<Record<string, string>>,
	callers: readonly string[],
	home = ".",
): string[] {
	const compared: string[] = [];
	const pending = new Set(callers);
	for (const text of pending) {
		for (const command of generatorCommands(text, home)) {
			const { dir, words } = unwrapGenerator(command.dir, command.words);
			const file = checkedScript(words);
			if (file) compared.push(posix.join(dir, file));
			if (dir !== home) continue;
			for (const name of scriptNames(words)) {
				const script = scripts[name];
				if (typeof script === "string") pending.add(script);
			}
		}
	}
	return compared;
}

export function uncomparedGeneratorFindings(
	{ files, compared, run }: Generators,
	comparisons: Comparisons,
): LedgerFindings {
	const unstarted = files.filter((file) => !compared.has(file));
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
		compared: new Set([
			...comparedGenerators(rootScripts, callers),
			...tested.flatMap(({ scripts, dir }) =>
				comparedGenerators(scripts, ["pnpm run test"], dir),
			),
		]),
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
