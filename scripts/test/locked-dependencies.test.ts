import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
	affectedLanes,
	mainGateScope,
	type ReadRootFile,
} from "../ci/affected-lanes.mts";
import { planDependentTests, type Repo } from "../ci/dependent-tests.mts";
import {
	type FilesNaming,
	filesQuoting,
	lockedChange,
	onlyLockedSettingsChanged,
	withDependencyScope,
} from "../ci/locked-dependencies.mts";

const app = "packages/app";
const lib = "packages/lib";
const other = "packages/other";
const WORKSPACE = "packages:\n  - packages/*\nallowBuilds:\n  esbuild: true\n";

type Versions = Readonly<Record<string, Readonly<Record<string, string>>>>;

function lock(
	importers: Versions,
	{ bins = [], settings = "" }: { bins?: string[]; settings?: string } = {},
): string {
	const used = new Set(
		Object.values(importers).flatMap((deps) =>
			Object.entries(deps).map(([name, version]) => `${name}@${version}`),
		),
	);
	return [
		`lockfileVersion: '9.0'${settings}`,
		"importers:",
		...Object.entries(importers).flatMap(([dir, deps]) => [
			`  ${dir}:`,
			"    dependencies:",
			...Object.entries(deps).flatMap(([name, version]) => [
				`      ${name}:`,
				`        specifier: ${version}`,
				`        version: ${version}`,
			]),
		]),
		"packages:",
		...[...used].flatMap((key) => [
			`  ${key}:`,
			`    resolution: {integrity: sha512-${key}}`,
			...(bins.includes(key) ? ["    hasBin: true"] : []),
		]),
		"snapshots:",
		...[...used].map((key) => `  ${key}: {}`),
		"",
	].join("\n");
}

const before = {
	".": { tool: "1.0.0" },
	[app]: { left: "1.0.0" },
	[lib]: { right: "1.0.0" },
	[other]: { right: "1.0.0" },
} satisfies Versions;
const naming =
	(files: Readonly<Record<string, readonly string[]>>): FilesNaming =>
	(names) =>
		new Map(names.map((name) => [name, files[name] ?? []]));

function change(
	after: Versions,
	files: Readonly<Record<string, readonly string[]>>,
	options: { bins?: string[]; settings?: string; workspace?: string } = {},
) {
	return lockedChange({
		lockfile: [
			lock(before, { bins: options.bins ?? [] }),
			lock(after, options),
		],
		workspace: [WORKSPACE, options.workspace ?? WORKSPACE],
		filesNaming: naming(files),
		submodules: [],
	});
}

const leftBumped = { ...before, [app]: { left: "2.0.0" } };

describe("locked dependency scope", () => {
	it("selects the files that import a changed dependency", () => {
		assert.deepEqual(change(leftBumped, { left: [`${app}/src/left.ts`] }), {
			packages: [app],
			manifests: new Set(),
			files: [`${app}/src/left.ts`],
		});
	});

	it("follows a dependency its package declares and another package loads", () => {
		assert.deepEqual(change(leftBumped, { left: [`${lib}/src/load.ts`] }), {
			packages: [app],
			manifests: new Set(),
			files: [`${lib}/src/load.ts`],
		});
	});

	it("keeps the whole package for an unnamed dependency or one with a command", () => {
		assert.deepEqual(change(leftBumped, {})?.manifests, new Set([app]));
		assert.deepEqual(
			change(
				leftBumped,
				{ left: [`${app}/src/left.ts`] },
				{ bins: ["left@2.0.0"] },
			)?.manifests,
			new Set([app]),
		);
	});

	it("keeps every user of a submodule package whole", () => {
		const sub = "external/sub";
		const linked = (version: string) =>
			`${lock({ ...before, [`${sub}/a`]: { left: version } }).replace(
				"packages:\n",
				`  ${sub}/b:
    dependencies:
      a:
        specifier: workspace:*
        version: link:../a
  packages/user:
    dependencies:
      b:
        specifier: workspace:*
        version: link:../../${sub}/b
packages:
`,
			)}`;
		assert.deepEqual(
			lockedChange({
				lockfile: [linked("1.0.0"), linked("2.0.0")],
				workspace: [WORKSPACE, WORKSPACE],
				filesNaming: naming({ left: [`${lib}/src/left.ts`] }),
				submodules: [sub],
			}),
			{
				packages: [`${sub}/a`, `${sub}/b`, "packages/user"],
				manifests: new Set([`${sub}/a`, `${sub}/b`, "packages/user"]),
				files: [],
			},
		);
	});

	it("scopes a changed root library to its users and widens for a root command", () => {
		const after = { ...before, ".": { tool: "2.0.0" } };
		assert.deepEqual(change(after, { tool: ["scripts/run.mts"] }), {
			packages: [],
			manifests: new Set(),
			files: ["scripts/run.mts"],
		});
		assert.equal(
			change(after, { tool: ["scripts/run.mts"] }, { bins: ["tool@2.0.0"] }),
			undefined,
		);
		assert.equal(change(after, {}), undefined);
		assert.deepEqual(
			change(after, { tool: [`${lib}/src/tool.ts`] })?.packages,
			[lib],
		);
	});

	it("widens for settings the resolutions do not record", () => {
		assert.equal(
			change(leftBumped, {}, { settings: "\nsettings:\n  hoist: true" }),
			undefined,
		);
		for (const [workspace, expected] of [
			[`${WORKSPACE}overrides:\n  left: 2.0.0\n`, true],
			[`${WORKSPACE}  sharp: false\n`, true],
			[`${WORKSPACE}  sharp: true\n`, false],
			[WORKSPACE.replace("esbuild: true", "esbuild: false"), false],
			[WORKSPACE.replace("packages/*", "apps/*"), false],
			[`${WORKSPACE}supportedArchitectures:\n  os:\n`, false],
		] as const)
			assert.equal(onlyLockedSettingsChanged(WORKSPACE, workspace), expected);
	});
});

it("matches quoted names, subpaths and computed names in the scope", () => {
	const output = [
		`HEAD:${app}/src/a.ts\0"@s/one"`,
		`HEAD:${app}/src/b.ts\0'@s/two/`,
		`HEAD:${lib}/src/c.ts\0\`@s/\${`,
		"",
	].join("\n");
	assert.deepEqual(
		filesQuoting(() => output, ["@s/one", "@s/two", "plain"], "HEAD"),
		new Map([
			["@s/one", [`${app}/src/a.ts`, `${lib}/src/c.ts`]],
			["@s/two", [`${app}/src/b.ts`, `${lib}/src/c.ts`]],
			["plain", []],
		]),
	);
});

describe("dependency edits in the planner", () => {
	const files = new Map([
		["package.json", "{}"],
		[
			`${app}/package.json`,
			JSON.stringify({
				name: "@hobo/app",
				scripts: { test: "vitest run" },
			}),
		],
		[`${app}/src/left.ts`, 'import "left";'],
		[`${app}/test/left.test.ts`, 'import "../src/left.ts";'],
		[`${app}/test/plain.test.ts`, "export {};"],
		[
			`${lib}/package.json`,
			JSON.stringify({
				name: "@hobo/lib",
				scripts: { test: "vitest run" },
			}),
		],
		[`${lib}/test/lib.test.ts`, "export {};"],
	]);
	const repo: Repo = {
		files: new Set(files.keys()),
		read: (path) => files.get(path),
		readBase: (path) => files.get(path),
		laneGlobs: ["packages/*"],
		workspaces: [
			{ name: "@hobo/app", dir: app, dependencies: [] },
			{ name: "@hobo/lib", dir: lib, dependencies: [] },
		],
	};
	const unscoped =
		(after: Versions): ReadRootFile =>
		(path, side) =>
			path === "pnpm-lock.yaml"
				? lock(side === "base" ? before : after)
				: path === "pnpm-workspace.yaml"
					? WORKSPACE
					: undefined;
	const reader = (
		after: Versions,
		users: Readonly<Record<string, readonly string[]>>,
	) => withDependencyScope(unscoped(after), naming(users), () => []);
	const left = reader(leftBumped, { left: [`${app}/src/left.ts`] });

	it("runs only the tests that reach a changed dependency", () => {
		const plan = planDependentTests(["pnpm-lock.yaml"], repo, left);
		assert.equal(plan.mode, "scoped");
		assert.deepEqual(plan.mode === "scoped" && [plan.full, [...plan.subsets]], [
			[],
			[[app, ["test/left.test.ts"]]],
		]);
	});

	it("runs a package whole when nothing names its changed dependency", () => {
		const plan = planDependentTests(
			["pnpm-lock.yaml"],
			repo,
			reader(leftBumped, {}),
		);
		assert.deepEqual(plan.mode === "scoped" && plan.full, [app]);
	});

	it("adds the packages a lockfile edit reaches beside an edited package", () => {
		const plan = planDependentTests(
			["pnpm-lock.yaml", `${lib}/src/new.ts`],
			repo,
			left,
		);
		assert.deepEqual(plan.mode === "scoped" && [plan.full, [...plan.subsets]], [
			[lib],
			[[app, ["test/left.test.ts"]]],
		]);
	});

	it("stays repository-wide for a reader without dependency scope", () => {
		const exists = (path: string) => repo.files.has(path);
		const plain = unscoped(leftBumped);
		const lanes = (path: string, read: ReadRootFile) =>
			affectedLanes([path], exists, ["packages/*"], read).mode;
		assert.equal(lanes("pnpm-lock.yaml", left), "filtered");
		for (const path of ["pnpm-lock.yaml", "pnpm-workspace.yaml"]) {
			assert.equal(lanes(path, plain), "all");
			assert.equal(mainGateScope([path], exists, plain).mode, "repo-wide");
			assert.equal(planDependentTests([path], repo, plain).mode, "all");
		}
	});

	it("widens when a lockfile cannot be compared", () => {
		for (const text of [undefined, "", "lockfileVersion: '9.0'\n"]) {
			const broken = withDependencyScope(
				(path, side) =>
					path === "pnpm-lock.yaml" && side === "head"
						? text
						: unscoped(leftBumped)(path, side),
				naming({ left: [`${app}/src/left.ts`] }),
				() => [],
			);
			assert.equal(broken.lockedChange?.(), undefined);
			assert.equal(
				planDependentTests(["pnpm-lock.yaml"], repo, broken).mode,
				"all",
			);
		}
	});
});
