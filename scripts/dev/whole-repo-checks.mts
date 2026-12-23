import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	CODEGEN_SHARED_PATHS,
	CODEGEN_VERSION_FILES,
} from "../lib/codegen-inputs.mts";
import { readWorkspace, selectBuild } from "./build-workspace.mts";
import type { Check } from "./relevant-check-policy.ts";

type Scripts = Readonly<Record<string, string>>;
type Reads = "every file" | ((root: string) => (file: string) => boolean);

interface Part {
	readonly reads: Reads;
	readonly command?: "node" | "pnpm";
	readonly args: (base: string) => readonly string[];
	readonly installWorkspaces?: readonly string[];
	readonly builds?: readonly string[];
}

const SCHEMA_SUITES = ["@hobo/bindles", "@hobo/stage-gate"];
const DELIVERY_FEATURES = "@hobo/example-cd-conformance-kit";

const run = (script: string) => (): readonly string[] => ["run", script];

const runAgainstBase =
	(script: string) =>
	(base: string): readonly string[] => ["run", script, "--", `--base=${base}`];

const wholeTree = (script: string): readonly Part[] => [
	{ reads: "every file", args: run(script) },
];

const wholeTreeAgainstBase = (script: string): readonly Part[] => [
	{ reads: "every file", args: runAgainstBase(script) },
];

function under(path: string): (file: string) => boolean {
	return (file) => file === path || file.startsWith(`${path}/`);
}

function readsGeneratedCode(root: string): (file: string) => boolean {
	const shared = [...CODEGEN_SHARED_PATHS, ...CODEGEN_VERSION_FILES].map(under);
	return (file) =>
		/(?:^|\/)(?:data-models|_generated)\//u.test(file) ||
		(file.endsWith("/package.json") &&
			existsSync(join(root, dirname(file), "data-models"))) ||
		shared.some((matches) => matches(file));
}

function readsPackages(
	...names: string[]
): (root: string) => (file: string) => boolean {
	return (root) => {
		const packages = selectBuild(readWorkspace(root), names, true).map(
			({ dir }) => under(dir),
		);
		return (file) => packages.some((matches) => matches(file));
	};
}

export const WHOLE_REPO_CHECKS = new Map<string, readonly Part[]>(
	Object.entries({
		"source:guard": wholeTreeAgainstBase("source:guard"),
		"tools:doctor": wholeTreeAgainstBase("tools:doctor"),
		"lint:boundaries": wholeTree("lint:boundaries"),
		"fleet:vocabulary": wholeTree("fleet:vocabulary"),
		"lint:test-deps": wholeTree("lint:test-deps"),
		"architecture:guard:all": wholeTree("architecture:guard:all"),
		konsistent: wholeTree("konsistent"),
		"lint:docs": wholeTree("lint:docs"),
		"design:lint": wholeTree("design:lint"),
		"skills:mirror-check": wholeTree("skills:mirror-check"),
		"case:check": wholeTree("case:check"),
		"test:schema": [
			{
				reads: "every file",
				command: "node",
				args: () => ["scripts/checks/sdk-contracts.ts"],
			},
			{
				reads: "every file",
				command: "node",
				args: () => [
					"--import",
					"./scripts/lib/ts-loader.mts",
					"scripts/checks/cue-schemas.ts",
				],
			},
			{
				reads: readsGeneratedCode,
				args: run("codegen:check:affected"),
				installWorkspaces: ["@hobo/schema-tools"],
			},
			{
				reads: readsPackages(...SCHEMA_SUITES),
				args: () => [
					...SCHEMA_SUITES.map((name) => `--filter=${name}`),
					"run",
					"test:schema",
				],
				installWorkspaces: SCHEMA_SUITES,
				builds: SCHEMA_SUITES,
			},
		],
		"test:unit": [{ reads: "every file", args: run("test:root") }],
		"test:behavior": [
			{
				reads: readsPackages(DELIVERY_FEATURES),
				args: run("test:behavior"),
				installWorkspaces: [DELIVERY_FEATURES],
				builds: [DELIVERY_FEATURES],
			},
		],
		"standards:check": wholeTreeAgainstBase("standards:check"),
		"licenses:check": wholeTree("licenses:check"),
		"docs:coverage": wholeTree("docs:coverage"),
		"docs:freshness": wholeTreeAgainstBase("docs:freshness"),
	}),
);

export function rootScripts(root: string): Scripts {
	const file = join(root, "package.json");
	return existsSync(file)
		? (JSON.parse(readFileSync(file, "utf8")).scripts ?? {})
		: {};
}

export function commandsIn(text: string): string[] {
	return [...text.matchAll(/\bpnpm run ([\w:.-]+)/gu)].flatMap(
		([, name]) => name ?? [],
	);
}

export function integrationChecks(scripts: Scripts): string[] {
	return commandsIn(scripts["check:integration"] ?? "");
}

export function wholeRepoCheckFindings(
	scripts: Scripts,
	repoWideTask: string,
): string[] {
	const integration = integrationChecks(scripts);
	const repoWide = new Set(commandsIn(repoWideTask));
	return [
		...integration
			.filter((name) => !WHOLE_REPO_CHECKS.has(name))
			.map(
				(name) =>
					`${name}: check:integration runs it, but WHOLE_REPO_CHECKS does not say which files it reads`,
			),
		...integration
			.filter((name) => !repoWide.has(name))
			.map(
				(name) =>
					`${name}: check:integration runs it, but the ci:check-wide task does not`,
			),
	];
}

export interface WholeRepoSelection {
	readonly files: readonly string[];
	readonly base: string;
	readonly root?: string;
	readonly scripts?: Scripts;
}

export function selectWholeRepoChecks({
	files,
	base,
	root = process.cwd(),
	scripts = rootScripts(root),
}: WholeRepoSelection): (Check & { builds: readonly string[] })[] {
	if (files.length === 0) return [];
	return integrationChecks(scripts).flatMap((name) => {
		const parts = WHOLE_REPO_CHECKS.get(name);
		if (!parts)
			throw new Error(
				`${name}: declare the files it reads in WHOLE_REPO_CHECKS (scripts/dev/whole-repo-checks.mts)`,
			);
		return parts
			.filter(({ reads }) => reads === "every file" || files.some(reads(root)))
			.map(({ command, args, reads, installWorkspaces, builds = [] }) => ({
				command: command ?? "pnpm",
				args: [...args(base)],
				reason:
					reads === "every file"
						? `${name} reads the whole repository, so any change can break it`
						: `a file ${name} reads changed`,
				installWorkspaces: installWorkspaces ?? [],
				builds,
			}));
	});
}
