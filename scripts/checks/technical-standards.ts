import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { wholeRepoCheckFindings } from "../dev/whole-repo-checks.mts";
import { GIT_OUTPUT_MAX_BUFFER } from "../lib/git-output.ts";
import { readWorkspaceInventory } from "../lib/workspace-packages.mts";
import { duplicateManifestKeys } from "./duplicate-manifest-keys.mts";
import { trackedEmptyTestCommandFindings } from "./empty-test-commands.mts";
import { trackedGatedTestFindings } from "./gated-tests.mts";
import { reportLeftovers } from "./ledger-findings.mts";
import {
	PINNED_FETCH_HELPER,
	trackedPinnedDownloadFindings,
} from "./pinned-downloads.mts";
import { trackedUnpinnedNodeFindings } from "./pinned-node-entrypoints.mts";
import { releaseAgeSettingFindings } from "./release-age-settings.mts";
import { PACT_LEDGER, trackedPactReplayFindings } from "./replayed-pacts.mts";
import { trackedTsxFindings } from "./tsx-runner.mts";
import {
	newUncheckedFindings,
	trackedUncheckedToolingFindings,
} from "./unchecked-tooling.mts";
import { trackedUncomparedGeneratorFindings } from "./uncompared-generators.mts";
import { ciCallers, unreachedCommandFindings } from "./unreached-commands.mts";
import { trackedUnreadCliOptions } from "./unread-cli-options.mts";

type Mode = "worktree" | "staged";

let base = "";
let mode: Mode = "worktree";
let resolvedBase: string | undefined;
const failures: string[] = [];

for (const arg of process.argv.slice(2)) {
	if (arg === "--staged") {
		mode = "staged";
	} else if (arg.startsWith("--base=")) {
		base = arg.slice("--base=".length);
	} else if (arg === "--help" || arg === "-h") {
		console.log(`Usage: node scripts/checks/technical-standards.ts [--staged] [--base=<git-ref>]

Enforces HoBo's compile-time-first technical standards on changed files:
- TypeScript toolchain is declared in package metadata.
- New JavaScript-family implementation files are rejected in favor of .ts.
- Common agent rules keep the Protobuf, CUE, parse-don't-validate,
  and PACT guidance present.
- Repository-wide data-model catalogs stay forbidden; CUE-backed data models
  live beside the package/project that owns the type.
- No tracked file depends on or runs the tsx runner.
- No manifest lists one dependency twice in a section.
- No tracked file downloads a file and then executes, extracts or installs it
  without checking a pinned sha256 digest.
- Git hooks, agent hooks, root lane scripts and the formal-check runner start
  lanes under the Node that mise.toml pins.
- Every root test, check, lint and verify command runs in a workflow or CI lane,
  or declares why it is local-only.
- Every declared test command, root or package, selects at least one test, and
  none passes an empty selection.
- A new test or formal-model file in a package is in a project that the
  package's typecheck script checks.
- pnpm-workspace.yaml keeps the seven-day wait on new dependency versions.
- A test replays every committed *.pact.json, or ${PACT_LEDGER} lists it.`);
		process.exit(0);
	}
}

function fail(message: string): void {
	failures.push(message);
}

function requireText(file: string, pattern: RegExp, message: string): void {
	const contents = readFileSync(file, "utf8");
	if (!pattern.test(contents)) {
		fail(message);
	}
}

function run(command: string, args: string[]): string {
	const result = spawnSync(command, args, {
		encoding: "utf8",
		shell: false,
		maxBuffer: GIT_OUTPUT_MAX_BUFFER,
	});

	if (result.status !== 0) {
		throw new Error(
			`${command} ${args.join(" ")} failed\n${result.stdout}${result.stderr}`,
		);
	}

	return result.stdout;
}

function refAvailable(ref: string): boolean {
	return (
		spawnSync(
			"git",
			["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`],
			{
				shell: false,
				stdio: "ignore",
			},
		).status === 0
	);
}

function effectiveBase(): string {
	if (!base) return "";
	if (resolvedBase !== undefined) return resolvedBase;
	if (refAvailable(base)) {
		resolvedBase = base;
		return resolvedBase;
	}
	if (refAvailable("HEAD~1")) {
		console.warn(`Base ref ${base} is unavailable; falling back to HEAD~1.`);
		resolvedBase = "HEAD~1";
		return resolvedBase;
	}
	console.warn(
		`Base ref ${base} is unavailable; falling back to working tree diff.`,
	);
	resolvedBase = "";
	return resolvedBase;
}

function baseRefAvailable(): boolean {
	return Boolean(effectiveBase());
}

function existsAtBase(file: string): boolean {
	if (!baseRefAvailable()) {
		return false;
	}
	return (
		spawnSync(
			"git",
			["cat-file", "-e", "--end-of-options", `${effectiveBase()}:${file}`],
			{
				shell: false,
				stdio: "ignore",
			},
		).status === 0
	);
}

function changedFiles(statuses: readonly string[] = ["A"]): string[] {
	const baseForDiff = mode === "staged" ? "" : effectiveBase();
	const nameStatus =
		mode === "staged"
			? run("git", [
					"diff",
					"--cached",
					"--name-status",
					"--find-renames=50%",
					"--diff-filter=ACMR",
				])
			: baseForDiff
				? run("git", [
						"diff",
						"--name-status",
						"--find-renames=50%",
						"--diff-filter=ACMR",
						`${baseForDiff}...HEAD`,
					])
				: run("git", [
						"diff",
						"--name-status",
						"--find-renames=50%",
						"--diff-filter=ACMR",
						"HEAD",
					]);

	const changed = nameStatus
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean)
		.flatMap((line) => {
			const [status, firstPath, secondPath] = line.split(/\t/);
			if (!status) {
				return [];
			}
			if (status.startsWith("R")) {
				return [];
			}
			if (status.startsWith("C")) {
				return secondPath ? [{ status: "A", file: secondPath }] : [];
			}
			return firstPath ? [{ status, file: firstPath }] : [];
		})
		.filter((entry) =>
			statuses.some((status) => entry.status.startsWith(status)),
		)
		.map((entry) => entry.file);

	const addedFiles =
		mode === "staged" && base
			? changed.filter((file) => !existsAtBase(file))
			: changed;

	if (mode === "worktree" && !base) {
		const untracked = run("git", ["ls-files", "--others", "--exclude-standard"])
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter(Boolean);
		addedFiles.push(...untracked);
	}

	return addedFiles;
}

function isJavaScriptImplementationFile(file: string): boolean {
	const normalized = file.replace(/\\/g, "/");
	return (
		/^(src|scripts|test)\//.test(normalized) &&
		/\.(?:js|mjs|cjs)$/.test(normalized)
	);
}

const toolchain = "7.1.2";
const stagedManifests = new Set(
	mode === "staged"
		? run("git", [
				"diff",
				"--cached",
				"--name-only",
				"--diff-filter=ACMR",
				"--",
				"package.json",
				"*/package.json",
				"pnpm-workspace.yaml",
			])
				.trim()
				.split("\n")
		: [],
);
function manifestText(file: string): string {
	return stagedManifests.has(file)
		? run("git", ["show", `:${file}`])
		: readFileSync(file, "utf8");
}
const lockedCompilers = new Set(
	Array.from(
		(mode === "staged"
			? run("git", ["show", ":pnpm-lock.yaml"])
			: readFileSync("pnpm-lock.yaml", "utf8")
		).matchAll(
			/(?:^|[\s('"])typescript@([0-9]+\.[0-9]+\.[0-9]+(?:-[\w.-]+)?)/gmu,
		),
		(match) => match[1],
	),
);
if (lockedCompilers.size !== 1 || !lockedCompilers.has(toolchain))
	fail(`pnpm-lock.yaml: only TypeScript ${toolchain} is allowed`);

type Manifest = Record<string, Record<string, string> | undefined>;
function checkDependencies(file: string, manifest: Manifest): void {
	for (const section of [
		"dependencies",
		"devDependencies",
		"optionalDependencies",
		"peerDependencies",
	]) {
		for (const [name, version] of Object.entries(manifest[section] ?? {})) {
			if (
				file === "package.json" &&
				version.startsWith("workspace:") &&
				name !== "@hobo/model-check"
			)
				fail(
					`${file}: ${name} makes its dependency tree a global Turbo input. Map the exported entry through #hobo imports and declare its build on the consuming root task.`,
				);
			if (
				(name === "typescript" && version !== toolchain) ||
				(version.startsWith("npm:typescript@") &&
					version !== `npm:typescript@${toolchain}`) ||
				name === "@typescript/typescript6"
			)
				fail(
					`${file}: expected TypeScript ${toolchain}, found ${name}@${version}`,
				);
		}
	}
	if (
		file === "package.json" &&
		manifest.devDependencies?.typescript !== toolchain
	)
		fail(`package.json: missing TypeScript ${toolchain} dev dependency`);
}

const packageJson: Manifest = JSON.parse(manifestText("package.json"));
checkDependencies("package.json", packageJson);
requireText(
	"AGENTS.md",
	/Protobuf/,
	"AGENTS.md: missing Protobuf agent guidance",
);
requireText("AGENTS.md", /CUE/, "AGENTS.md: missing CUE agent guidance");
requireText(
	"AGENTS.md",
	/Parse, don't validate/,
	"AGENTS.md: missing parse-don't-validate guidance",
);
requireText("AGENTS.md", /PACT/, "AGENTS.md: missing PACT agent guidance");
const newJavaScriptFiles = changedFiles()
	.filter(isJavaScriptImplementationFile)
	.sort();
if (newJavaScriptFiles.length > 0) {
	fail(
		[
			"New JavaScript-family implementation files detected; use TypeScript (.ts) for new code or track an exception in Linear:",
			...newJavaScriptFiles.map((file) => `- ${file}`),
		].join("\n"),
	);
}

const OUT_OF_BAND_HOOKS = ["build", "prebuild", "pretest"] as const;
const BUILD_HOOKS = ["prebuild", "build", "postbuild"] as const;
const TEST_HOOK = /^(?:pre|post)?test(?::|$)/u;
const scriptSegments = (script: string | undefined) =>
	(script ?? "")
		.split("&&")
		.map((part) => part.trim())
		.filter(Boolean);
const outOfBandBuilds: string[] = [];
const selfBuildingTests: string[] = [];
const duplicateDependencies: string[] = [];
for (const file of run("git", ["ls-files", "**/package.json"])
	.split(/\r?\n/)
	.map((line) => line.trim())
	.filter(Boolean)
	.filter((file) => !file.includes("node_modules") && existsSync(file))) {
	let manifest: Manifest;
	const text = manifestText(file);
	for (const { field, name } of duplicateManifestKeys(text))
		duplicateDependencies.push(`${file} :: ${field} :: ${name}`);
	try {
		manifest = JSON.parse(text) as typeof manifest;
		checkDependencies(file, manifest);
	} catch {
		continue;
	}
	for (const hook of OUT_OF_BAND_HOOKS) {
		const script = manifest.scripts?.[hook];
		if (!script) continue;
		for (const segment of script.split("&&").map((part) => part.trim())) {
			if (/^pnpm(\s+--filter\s+\S+)+\s+(run\s+)?build$/.test(segment)) {
				outOfBandBuilds.push(`${file} :: ${hook} :: ${segment}`);
			}
		}
	}
	const buildSteps = new Set(
		BUILD_HOOKS.flatMap((hook) => scriptSegments(manifest.scripts?.[hook])),
	);
	for (const [hook, script] of Object.entries(manifest.scripts ?? {})) {
		if (!TEST_HOOK.test(hook)) continue;
		for (const segment of scriptSegments(script)) {
			if (buildSteps.has(segment) || /^pnpm\s+(run\s+)?build$/.test(segment)) {
				selfBuildingTests.push(`${file} :: ${hook} :: ${segment}`);
			}
		}
	}
}
if (outOfBandBuilds.length > 0) {
	fail(
		[
			"Package scripts must not build other workspace packages; turbo's `^build` already does, and these run uncached underneath it. Delete the segment, or use `node --experimental-strip-types <rel>/scripts/dev/ensure-built.mts` if the package needs its own output before tests:",
			...outOfBandBuilds.map((entry) => `- ${entry}`),
		].join("\n"),
	);
}

if (duplicateDependencies.length > 0) {
	fail(
		[
			"A dependency is listed twice in one manifest section; JSON keeps only the last entry, so remove the duplicate:",
			...duplicateDependencies.map((entry) => `- ${entry}`),
		].join("\n"),
	);
}

if (selfBuildingTests.length > 0) {
	fail(
		[
			"Test scripts must not rebuild their own package or repeat a step of its build: CI runs several workspace test commands at once, and a rebuild rewrites dist/ while dependents compile against it. Use `node --experimental-strip-types <rel>/scripts/dev/ensure-built.mts` for that step instead:",
			...selfBuildingTests.map((entry) => `- ${entry}`),
		].join("\n"),
	);
}

if (existsSync("contracts/data-models")) {
	fail(
		"central contracts/data-models is forbidden; CUE-backed data models must live in the owning project/package data-models folder",
	);
}

if (packageJson.scripts?.["contracts:data-models"]) {
	fail(
		"package.json must not define contracts:data-models; do not regenerate a central data-model catalog",
	);
}

const automationChanges = run("git", [
	"diff",
	"--unified=0",
	...(mode === "staged"
		? ["--cached"]
		: effectiveBase()
			? [`${effectiveBase()}...HEAD`]
			: ["HEAD"]),
	"--",
	"package.json",
	"*/package.json",
	".githooks/*",
	".github/workflows/*.yml",
	".github/workflows/*.yaml",
	"scripts/*.sh",
]);
let automationFile = "";
for (const line of automationChanges.split("\n")) {
	if (line.startsWith("+++ b/")) automationFile = line.slice(6);
	else if (
		line.startsWith("+") &&
		/(?:^|[\s="';&|(/])tsc(?:\.cmd|\.exe|\.js|@[\w.^~-]+)?(?=$|[\s"';&|)])/u.test(
			line.slice(1),
		)
	)
		fail(
			`${automationFile}: use tsrs for workspace type checking and emission`,
		);
}

const rootScripts: Record<string, string> | undefined = JSON.parse(
	readFileSync("package.json", "utf8"),
).scripts;
const callers = rootScripts ? ciCallers() : [];
const unreachedFindings = rootScripts
	? unreachedCommandFindings(rootScripts, callers)
	: { refused: [], leftover: [] };
reportLeftovers("LOCAL_ONLY_COMMANDS", unreachedFindings.leftover);
if (unreachedFindings.refused.length > 0) {
	fail(
		[
			"A root check that no workflow or CI lane runs can break with nothing reporting it. Run it in the lane that owns its files (scripts/ci/lanes), delete it when another command runs the same files, or say why it is local-only in LOCAL_ONLY_COMMANDS (scripts/checks/unreached-commands.mts):",
			...unreachedFindings.refused.map((finding) => `- ${finding}`),
		].join("\n"),
	);
}

const emptyFindings = rootScripts
	? trackedEmptyTestCommandFindings(rootScripts)
	: [];
if (emptyFindings.length > 0) {
	fail(
		[
			"A test command that selects no test passes without testing anything. Point it at the tests it names, or remove it with its docs (scripts/checks/empty-test-commands.mts):",
			...emptyFindings.map((finding) => `- ${finding}`),
		].join("\n"),
	);
}

const gatedFindings = rootScripts
	? trackedGatedTestFindings(rootScripts, ciCallers({ unattended: true }))
	: { refused: [], leftover: [], leftOut: [] };
reportLeftovers("GATE_DECLARATIONS", gatedFindings.leftover);
if (gatedFindings.refused.length > 0) {
	fail(
		[
			"A test that runs only when a variable is set passes without running when nothing sets it. Run the file in a CI lane that sets the variable (scripts/ci/lanes), or declare in GATE_DECLARATIONS (scripts/checks/gated-tests.mts) what it needs that CI must not have:",
			...gatedFindings.refused.map((finding) => `- ${finding}`),
		].join("\n"),
	);
}

if (gatedFindings.leftOut.length > 0) {
	fail(
		[
			"A test file that its package's test script leaves out runs only where a CI lane names it. Add it to that script, or run it in a lane that a pull request, a merge group, a push to main or a schedule starts (scripts/ci/lanes). A lane or workflow that only a person starts does not count:",
			...gatedFindings.leftOut.map((finding) => `- ${finding}`),
		].join("\n"),
	);
}

const repoWideTasks = ".mise/tasks/fabric.toml";
const uncheckedFindings = rootScripts
	? trackedUncheckedToolingFindings(rootScripts)
	: { refused: [], leftover: [] };
reportLeftovers("UNCHECKED_TOOLING", uncheckedFindings.leftover);
if (uncheckedFindings.refused.length > 0) {
	fail(
		[
			"Repository tooling that nothing type-checks or tests breaks unnoticed. Include the file in the root tsconfig.json or its tool's own project, run its test in a lane that a change or a schedule starts (scripts/ci/lanes), or give the reason in UNCHECKED_TOOLING (scripts/checks/unchecked-tooling.mts):",
			...uncheckedFindings.refused.map((finding) => `- ${finding}`),
		].join("\n"),
	);
}

const newUnchecked = rootScripts
	? newUncheckedFindings(changedFiles(), readWorkspaceInventory())
	: [];
if (newUnchecked.length > 0) {
	fail(
		[
			"A new test or model file that its package does not type-check breaks unnoticed when an export it uses changes. Include it in a tsconfig that the package's typecheck script names, for example a tsconfig.test.json that extends tsconfig.json with noEmit:",
			...newUnchecked.map((finding) => `- ${finding}`),
		].join("\n"),
	);
}

const uncomparedFindings = rootScripts
	? trackedUncomparedGeneratorFindings(rootScripts)
	: { refused: [], leftover: [] };
reportLeftovers("COMPARED_GENERATORS", uncomparedFindings.leftover);
if (uncomparedFindings.refused.length > 0) {
	fail(
		[
			"A generated file that nothing compares with its generator goes out of date unnoticed. Run the generator's --check mode in a lane or a package test script, or compare its output in a test and name that test in COMPARED_GENERATORS (scripts/checks/uncompared-generators.mts). If nothing uses the output, delete it with its generator:",
			...uncomparedFindings.refused.map((finding) => `- ${finding}`),
		].join("\n"),
	);
}

const wholeRepoFindings =
	rootScripts && existsSync(repoWideTasks)
		? wholeRepoCheckFindings(
				rootScripts,
				readFileSync(repoWideTasks, "utf8")
					.split('["ci:check-wide"]')[1]
					?.split("\n[")[0] ?? "",
			)
		: [];
if (wholeRepoFindings.length > 0) {
	fail(
		[
			"A check that only repo-wide runs start lets a pull request break it unseen and then stops every later merge group. Declare the files it reads in WHOLE_REPO_CHECKS (scripts/dev/whole-repo-checks.mts) and list it in the ci:check-wide task (.mise/tasks/fabric.toml):",
			...wholeRepoFindings.map((finding) => `- ${finding}`),
		].join("\n"),
	);
}

const pactFindings = trackedPactReplayFindings(effectiveBase() || "HEAD");
reportLeftovers(PACT_LEDGER, pactFindings.leftover);
if (pactFindings.refused.length > 0) {
	fail(
		[
			`A committed pact that no test replays proves nothing. Load it in a test and drive its recorded interactions through the real code. If that cannot be done, give the reason under consumerOnly in ${PACT_LEDGER}. Its unreplayed list only shrinks:`,
			...pactFindings.refused.map((finding) => `- ${finding}`),
		].join("\n"),
	);
}

const tsxFindings = trackedTsxFindings(mode === "staged");
if (tsxFindings.length > 0) {
	fail(
		[
			"HoBo does not use the tsx runner. Run TypeScript with plain `node` (type stripping), or `node --import ./scripts/lib/ts-loader.mts` when a file needs a transform (enums, parameter properties, namespaces, decorators, `.js` specifiers for `.ts` files); Vitest runs tests itself:",
			...tsxFindings.map(
				(finding) => `- ${finding.file}:${finding.line}: ${finding.text}`,
			),
		].join("\n"),
	);
}

const releaseAgeFindings = releaseAgeSettingFindings(
	manifestText("pnpm-workspace.yaml"),
);
if (releaseAgeFindings.length > 0) {
	fail(
		[
			"pnpm-workspace.yaml must keep the seven-day wait on new dependency versions. A security fix that cannot wait goes in scripts/ci/data-models/release_age.cue:",
			...releaseAgeFindings.map((finding) => `- ${finding}`),
		].join("\n"),
	);
}

const pinnedDownloadFindings = trackedPinnedDownloadFindings(mode === "staged");
if (pinnedDownloadFindings.length > 0) {
	fail(
		[
			`Downloads that are executed, extracted or installed must be checked against a pinned sha256 digest first. In TypeScript use ${PINNED_FETCH_HELPER}; in shell, Dockerfiles and workflows download to a file and run \`sha256sum -c\` against the pinned digest before using it; never pipe a download into a shell or archive tool:`,
			...pinnedDownloadFindings.map(
				(finding) => `- ${finding.file}:${finding.line}: ${finding.text}`,
			),
		].join("\n"),
	);
}

const unpinnedNodeFindings = trackedUnpinnedNodeFindings(mode === "staged");
if (unpinnedNodeFindings.length > 0) {
	fail(
		[
			"Entrypoints that start lanes must use the Node mise.toml pins, not the first one on PATH. In a shell script source scripts/lib/pinned-node.sh and call use_pinned_node before node; in a hook config or root script run `sh <root>/scripts/dev/with-pinned-node.sh node ...`:",
			...unpinnedNodeFindings.map(
				(finding) => `- ${finding.file}:${finding.line}: ${finding.text}`,
			),
		].join("\n"),
	);
}

const unreadOptions = trackedUnreadCliOptions(mode === "staged");
if (unreadOptions.length > 0) {
	fail(
		[
			"The CLI accepts these options but no CLI source reads them, so they change nothing. Remove each option with its help and docs, or make the command use it:",
			...unreadOptions.map(
				({ file, line, option }) => `- ${file}:${line}: ${option}`,
			),
		].join("\n"),
	);
}

if (failures.length > 0) {
	console.error(failures.join("\n"));
	process.exit(1);
}

console.log("technical standards ok");
