import { readFileSync } from "node:fs";
import { matchesGlob, relative, resolve } from "node:path";
import ts from "typescript";
import { isManualVerificationWorkspace } from "../lib/manual-verification-tests.mts";
import { gitLsFiles, rootUnitTestFiles } from "../lib/unit-test-selection.ts";
import { readWorkspaceInventory } from "../lib/workspace-packages.mts";
import { ciTestRuns, runsFile } from "./gated-tests.mts";
import type { LedgerFindings } from "./ledger-findings.mts";
import { ciCallers, reachedCommands } from "./unreached-commands.mts";

type Exceptions = Readonly<Record<string, string>>;
type Tooling = Readonly<{
	files: readonly string[];
	typeChecked: ReadonlySet<string>;
	run: (file: string) => boolean;
}>;

const TEST_FILE = /\.(?:test|spec)\.[cm]?tsx?$/u;
const PACKAGE_FILE = /^(?:apps|examples|packages)\//u;
const MODEL_FILE = /\/model\/.*\.[cm]?tsx?$/u;
const TSRS_COMMAND = /\btsrs\b[^&|;]*/gu;
const CHECKED_PROJECT = /\btsrs\b[^&|;]*?\s(?:-p|--project)\s+(\S+)/gu;

const SEPARATE_INSTALL =
	"a tool a person starts, whose README installs packages that this repository does not have";
const REJECTED_SAMPLE =
	"a sample the lint rule under test must refuse, so it is not valid code";
const PACKED_SDK =
	"scripts/release/verify-cli-sdk-artifacts.mts type-checks it against the packed SDK";

export const UNCHECKED_TOOLING = {
	".codex/skills/hobo-cloud-auth/**": SEPARATE_INSTALL,
	".codex/skills/hobo-relay-recovery/**": SEPARATE_INSTALL,
	"patches/dist/**": "vendored build output of another project",
	"scripts/release/financial-sdk-acceptance-child.mts": PACKED_SDK,
	"scripts/release/iac-sdk-acceptance-child.mts": PACKED_SDK,
	"scripts/test/fixtures/fail-open-decision/**": REJECTED_SAMPLE,
	"scripts/test/fixtures/partial-order/**": REJECTED_SAMPLE,
} satisfies Exceptions;

export function checkedProjects(script: string): string[] {
	return [...script.matchAll(CHECKED_PROJECT)].flatMap(
		([, project]) => project ?? [],
	);
}

function packageProjects(script: string): string[] {
	return [...script.matchAll(TSRS_COMMAND)].flatMap(([command]) => {
		const named = checkedProjects(command);
		return named.length > 0 ? named : ["tsconfig.json"];
	});
}

export function newUncheckedFindings(
	added: readonly string[],
	workspaces: readonly Readonly<{
		dir: string;
		scripts: Readonly<Record<string, string>>;
	}>[],
): string[] {
	const checkedFiles = new Map<string, ReadonlySet<string>>();
	return added
		.filter(
			(file) =>
				PACKAGE_FILE.test(file) &&
				(TEST_FILE.test(file) || MODEL_FILE.test(file)),
		)
		.flatMap((file) => {
			const owner = workspaces
				.filter(({ dir }) => file.startsWith(`${dir}/`))
				.sort((left, right) => right.dir.length - left.dir.length)[0];
			if (!owner) return [`${file}: no workspace package owns it`];
			const { dir, scripts } = owner;
			const checked =
				checkedFiles.get(dir) ??
				new Set(
					packageProjects(scripts.typecheck ?? "").flatMap((project) =>
						projectFiles(resolve(dir, project)),
					),
				);
			checkedFiles.set(dir, checked);
			return checked.has(file)
				? []
				: [`${file}: the typecheck script of ${dir} does not include it`];
		});
}

export function projectFiles(config: string): string[] {
	const parsed = ts.getParsedCommandLineOfConfigFile(config, undefined, {
		...ts.sys,
		onUnRecoverableConfigFileDiagnostic: ({ messageText }) => {
			throw new Error(
				`${config}: ${ts.flattenDiagnosticMessageText(messageText, "\n")}`,
			);
		},
	});
	if (!parsed) throw new Error(`${config}: cannot be read`);
	return parsed.fileNames.map((file) => relative(".", file));
}

export function uncheckedToolingFindings(
	{ files, typeChecked, run }: Tooling,
	exceptions: Exceptions,
): LedgerFindings {
	const problems = files.flatMap((file) => [
		...(typeChecked.has(file)
			? []
			: [{ file, problem: "no project that CI type-checks includes it" }]),
		...(TEST_FILE.test(file) && !run(file)
			? [{ file, problem: "nothing runs it unless a person starts it" }]
			: []),
	]);
	const patterns = Object.keys(exceptions);
	return {
		refused: [
			...problems
				.filter(
					({ file }) => !patterns.some((pattern) => matchesGlob(file, pattern)),
				)
				.map(({ file, problem }) => `${file}: ${problem}`),
			...Object.entries(exceptions)
				.filter(([, reason]) => reason.trim() === "")
				.map(([pattern]) => `${pattern}: excepted without a reason`),
		],
		leftover: patterns
			.filter(
				(pattern) => !problems.some(({ file }) => matchesGlob(file, pattern)),
			)
			.map((pattern) => `${pattern}: excepted, but nothing there is unchecked`),
	};
}

export function trackedTooling(
	rootScripts: Readonly<Record<string, string>>,
	callers: readonly string[],
): Tooling {
	const files = gitLsFiles([
		"--",
		"*.ts",
		"*.tsx",
		"*.mts",
		"*.cts",
		":!apps",
		":!examples",
		":!external",
		":!packages",
	]);
	const workspaces = readWorkspaceInventory();
	const tools = workspaces.filter(({ dir }) => dir.startsWith("tools/"));
	const root = { dir: ".", name: "", scripts: rootScripts };
	const typeChecked = new Set(
		[
			...[...reachedCommands(rootScripts, callers)].map((name) => ({
				dir: ".",
				script: rootScripts[name] ?? "",
			})),
			...tools.map(({ dir, scripts }) => ({
				dir,
				script: scripts.typecheck ?? "",
			})),
		].flatMap(({ dir, script }) =>
			checkedProjects(script).flatMap((project) =>
				projectFiles(resolve(dir, project)),
			),
		),
	);
	const affectedWorkspaceTests = tools
		.filter(({ dir }) => !isManualVerificationWorkspace(dir))
		.map(({ name }) => `pnpm --filter ${name} run test`);
	const runs = ciTestRuns(
		[...callers, ...affectedWorkspaceTests],
		[root, ...workspaces],
		{ files, read: (file) => readFileSync(file, "utf8") },
	);
	const rootTests = new Set(rootUnitTestFiles());
	return {
		files,
		typeChecked,
		run: (file) =>
			rootTests.has(file) || runs.some((run) => runsFile(run, file)),
	};
}

export function trackedUncheckedToolingFindings(
	rootScripts: Readonly<Record<string, string>>,
): LedgerFindings {
	return uncheckedToolingFindings(
		trackedTooling(rootScripts, ciCallers({ unattended: true })),
		UNCHECKED_TOOLING,
	);
}
