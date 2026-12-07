import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { availableParallelism } from "node:os";
import { basename, join, resolve } from "node:path";

import { readWorkspaces } from "../ci/job-scope.mts";
import { commandForPlatform, sanitizeNodeOptions } from "../lib/env.ts";
import { GIT_OUTPUT_MAX_BUFFER } from "../lib/git-output.ts";
import { isNodeTestFile } from "../lib/unit-test-selection.ts";
import {
	type AffectedTests,
	type Change,
	type ChangeKind,
	describeSelection,
	parseVitestScript,
	planTestSelection,
	type SelectionPlan,
	type SelectionUnit,
	type SelectionWorkspace,
} from "./test-selection.mts";

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const valueOf = (name: string) =>
	args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
const staged = flag("--staged");
const explain = flag("--explain");
const json = flag("--json");
const watch = flag("--watch");
const base = valueOf("--base") ?? process.env.HOBO_CHECK_BASE;
const root = process.cwd();
const TEST_FILE = /\.(?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$/u;
const SKIPPED = /^(?:external|node_modules)\/|\/node_modules\//u;

function git(gitArgs: readonly string[]): string {
	const result = spawnSync("git", gitArgs, {
		encoding: "utf8",
		maxBuffer: GIT_OUTPUT_MAX_BUFFER,
	});
	if (result.status !== 0) {
		console.error(
			`fail  test selection — git ${gitArgs.join(" ")} failed: ${result.stderr.trim()}`,
		);
		process.exit(2);
	}
	return result.stdout;
}

const lines = (text: string) =>
	text.split(/\r?\n/u).filter((line) => line !== "");

function kindOf(status: string): ChangeKind {
	if (status.startsWith("D")) return "deleted";
	if (status.startsWith("A")) return "added";
	return "modified";
}

export function collectChanges(): Change[] {
	const changes = new Map<string, ChangeKind>();
	const diffArgs = staged
		? ["diff", "--cached", "--name-status", "--no-renames"]
		: [
				"diff",
				"--name-status",
				"--no-renames",
				base === undefined
					? "HEAD"
					: git(["merge-base", base, "HEAD"]).trim() || base,
			];
	for (const line of lines(git(diffArgs))) {
		const [status = "", path = ""] = line.split("\t");
		if (path !== "" && !SKIPPED.test(path)) changes.set(path, kindOf(status));
	}
	if (!staged)
		for (const path of lines(
			git(["ls-files", "--others", "--exclude-standard"]),
		))
			if (!SKIPPED.test(path)) changes.set(path, "added");
	return [...changes].map(([path, kind]) => ({ path, kind }));
}

function selectionWorkspaces(): SelectionWorkspace[] {
	const listed = existsSync("pnpm-workspace.yaml") ? readWorkspaces() : [];
	const dirs = listed.some((workspace) => workspace.dir === ".")
		? listed
		: [...listed, { dir: ".", name: "hobo-design", dependencies: [] }];
	return dirs.map((workspace) => {
		let testScript: string | undefined;
		try {
			const manifest: { scripts?: { test?: string } } = JSON.parse(
				readFileSync(join(workspace.dir, "package.json"), "utf8"),
			);
			testScript = manifest.scripts?.test;
		} catch {
			testScript = undefined;
		}
		return {
			dir: workspace.dir,
			name: workspace.name,
			testScript,
			hasDist: existsSync(join(workspace.dir, "dist")),
			ownConfigs: ownConfigs(workspace.dir),
		};
	});
}

const RELEASE_INTEGRATION_CONFIG = "vitest.release-integration.config.ts";

function ownConfigs(dir: string): ReadonlyMap<string, readonly string[]> {
	const list = join(dir, "test/support/release-integration-test-files.ts");
	if (!existsSync(join(dir, RELEASE_INTEGRATION_CONFIG)) || !existsSync(list))
		return new Map();
	return new Map([
		[
			RELEASE_INTEGRATION_CONFIG,
			[...readFileSync(list, "utf8").matchAll(/"(test\/[^"]+)"/gu)].map(
				(match) => match[1] ?? "",
			),
		],
	]);
}

function testFiles(): string[] {
	return [
		...new Set([
			...lines(git(["ls-files"])),
			...lines(git(["ls-files", "--others", "--exclude-standard"])),
		]),
	].filter(
		(path) => TEST_FILE.test(path) && !SKIPPED.test(path) && existsSync(path),
	);
}

type SovraResolveOptions = Readonly<{
	extensions: readonly string[];
	extensionAlias: Readonly<Record<string, readonly string[]>>;
	conditionNames: readonly string[];
}>;

function sovraAffected(): AffectedTests | undefined {
	try {
		const { getAffected } = createRequire(import.meta.url)("sovra") as {
			getAffected: (
				tests: string[],
				changes: string[],
				options: SovraResolveOptions,
				ignoreTypeImports: boolean,
				requireAliases: string[],
			) => { files: string[] };
		};
		const options: SovraResolveOptions = {
			extensions: [
				".ts",
				".tsx",
				".mts",
				".cts",
				".js",
				".mjs",
				".cjs",
				".json",
			],
			extensionAlias: {
				".js": [".ts", ".tsx", ".js"],
				".mjs": [".mts", ".mjs"],
				".cjs": [".cts", ".cjs"],
			},
			conditionNames: ["import", "node", "default", "require"],
		};
		const absolute = (path: string) =>
			path.startsWith("npm:") ? path : resolve(root, path);
		return (tests, changes) =>
			getAffected(tests.map(absolute), changes.map(absolute), options, true, [
				"vi.importActual",
				"vi.importMock",
				"vi.mock",
				"vi.doMock",
			]).files.map((file) => file.slice(root.length + 1));
	} catch (cause) {
		console.error(
			`test selection: sovra is unavailable here (${cause instanceof Error ? cause.message : String(cause)})`,
		);
		return undefined;
	}
}

function mentioning(tests: readonly string[]) {
	return (path: string): string[] => {
		const name = basename(path);
		return tests.filter(
			(test) =>
				test.startsWith("scripts/") &&
				readFileSync(test, "utf8").includes(name),
		);
	};
}

export function selectTests(changes: readonly Change[]): SelectionPlan {
	const affected = sovraAffected();
	if (affected === undefined)
		return { mode: "all", reason: "the sovra import graph is unavailable" };
	const tests = testFiles();
	return planTestSelection({
		changes,
		workspaces: selectionWorkspaces(),
		testFiles: tests,
		runnerOf: (file) =>
			existsSync(file) && isNodeTestFile(file) ? "node-test" : "vitest",
		exists: existsSync,
		affected,
		mentioning: mentioning(tests),
	});
}

type Step = Readonly<{
	label: string;
	command: string;
	args: string[];
	cwd?: string;
}>;

function pnpm(pnpmArgs: string[], cwd?: string): Step {
	const invocation = commandForPlatform("pnpm", pnpmArgs);
	const step: Step = {
		label: ["pnpm", ...pnpmArgs].join(" "),
		command: invocation.command,
		args: invocation.args,
	};
	if (cwd === undefined) return step;
	return { ...step, cwd };
}

export function unitSteps(
	unit: SelectionUnit,
	workspaces: readonly SelectionWorkspace[],
): Step[] {
	if (unit.runner === "node-test")
		return [
			{
				label: `node --import tsx --test ${unit.files.join(" ")}`,
				command: process.execPath,
				args: ["--import", "tsx", "--test", ...unit.files],
			},
		];
	if (unit.workspace === ".")
		return [
			pnpm([
				"exec",
				"vitest",
				"run",
				"--config",
				"vitest.config.ts",
				"--passWithNoTests",
				...unit.files,
			]),
		];
	if (unit.whole)
		return [
			pnpm([
				"exec",
				"turbo",
				"run",
				"test",
				`--filter=./${unit.workspace}`,
				"--output-logs=new-only",
			]),
		];
	const script = workspaces.find(
		(workspace) => workspace.dir === unit.workspace,
	)?.testScript;
	const command = parseVitestScript(script);
	if (command === undefined) return [];
	if (unit.config !== undefined)
		return [
			pnpm([
				"--dir",
				unit.workspace,
				"exec",
				"vitest",
				"run",
				"--config",
				unit.config,
				...unit.files,
			]),
		];
	return [
		...command.prelude.map((segment) =>
			pnpm(["--dir", unit.workspace, "exec", "sh", "-c", segment]),
		),
		pnpm([
			"--dir",
			unit.workspace,
			"exec",
			"vitest",
			"run",
			"--passWithNoTests",
			...command.flags,
			...unit.files,
		]),
	];
}

export function watchStep(
	unit: SelectionUnit,
	workspaces: readonly SelectionWorkspace[],
): Step | undefined {
	if (unit.runner !== "vitest") return undefined;
	if (unit.workspace === ".")
		return pnpm([
			"exec",
			"vitest",
			"watch",
			"--config",
			"vitest.config.ts",
			"--passWithNoTests",
			...unit.files,
		]);
	if (unit.config !== undefined)
		return pnpm([
			"--dir",
			unit.workspace,
			"exec",
			"vitest",
			"watch",
			"--config",
			unit.config,
		]);
	const command = parseVitestScript(
		workspaces.find((workspace) => workspace.dir === unit.workspace)
			?.testScript,
	);
	if (command === undefined) return undefined;
	return pnpm([
		"--dir",
		unit.workspace,
		"exec",
		"vitest",
		"watch",
		"--passWithNoTests",
		...command.flags,
	]);
}

function runStep(step: Step): Promise<number> {
	console.log(
		`\n▶ ${step.cwd === undefined ? "" : `(${step.cwd}) `}${step.label}`,
	);
	const child = spawn(step.command, step.args, {
		stdio: "inherit",
		cwd: step.cwd,
		env: sanitizeNodeOptions(),
	});
	return new Promise((done) => {
		child.once("error", (error) => {
			console.error(`fail  ${step.label} — ${error.message}`);
			done(1);
		});
		child.once("exit", (code) => done(code ?? 1));
	});
}

async function runSequence(steps: readonly Step[]): Promise<number> {
	for (const step of steps) {
		const status = await runStep(step);
		if (status !== 0) return status;
	}
	return 0;
}

async function runBounded(
	jobs: readonly (readonly Step[])[],
	limit: number,
): Promise<number> {
	let next = 0;
	let failed = 0;
	const worker = async () => {
		while (next < jobs.length) {
			const job = jobs[next];
			next += 1;
			const status = await runSequence(job ?? []);
			if (status !== 0) failed = status;
		}
	};
	await Promise.all(
		Array.from({ length: Math.min(limit, jobs.length) }, worker),
	);
	return failed;
}

if (import.meta.url === `file://${process.argv[1]}`) {
	const plan = selectTests(collectChanges());
	if (json) {
		console.log(JSON.stringify(plan));
		process.exit(0);
	}
	console.log(describeSelection(plan));
	if (explain || plan.mode === "none") process.exit(0);
	if (watch && plan.mode === "all") {
		console.error(
			`fail  test:watch — ${plan.reason}; watch mode needs a selection, so run pnpm run test:changed first`,
		);
		process.exit(2);
	}
	if (plan.mode === "all") {
		process.exit(
			await runSequence([
				pnpm([
					"exec",
					"turbo",
					"run",
					"test",
					"--affected",
					"--continue",
					"--output-logs=new-only",
					...(process.env.HOBO_TURBO_CONCURRENCY
						? [`--concurrency=${process.env.HOBO_TURBO_CONCURRENCY}`]
						: []),
				]),
			]),
		);
	}
	const workspaces = selectionWorkspaces();
	if (plan.build.length > 0) {
		const built = await runSequence([
			pnpm([
				"exec",
				"turbo",
				"run",
				"build",
				...plan.build.map((dir) => `--filter=./${dir}`),
				"--output-logs=errors-only",
			]),
		]);
		if (built !== 0) process.exit(built);
	}
	if (watch) {
		const watchers = plan.units.flatMap((unit) => {
			const step = watchStep(unit, workspaces);
			if (step === undefined)
				console.log(
					`skip  ${unit.workspace} [${unit.runner}] has no vitest watch mode; run pnpm run test:changed for it`,
				);
			return step === undefined ? [] : [[step]];
		});
		if (plan.build.length > 0)
			watchers.push([
				pnpm([
					"exec",
					"turbo",
					"watch",
					"build",
					...plan.build.map((dir) => `--filter=./${dir}`),
					"--output-logs=errors-only",
				]),
			]);
		process.exit(await runBounded(watchers, watchers.length));
	}
	const limit = Math.max(
		1,
		Number.parseInt(process.env.HOBO_TEST_SELECTION_CONCURRENCY ?? "", 10) ||
			Math.max(1, Math.floor(availableParallelism() / 2)),
	);
	const status = await runBounded(
		plan.units.map((unit) => unitSteps(unit, workspaces)),
		limit,
	);
	console.log(
		status === 0
			? "\nok  test selection — every selected test passed"
			: `\nfail  test selection — exit ${status}`,
	);
	process.exit(status);
}
