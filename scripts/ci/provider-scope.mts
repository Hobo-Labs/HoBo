import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { uniqueEntries } from "../lib/input-schemas.mts";
import { isManualVerificationTest } from "../lib/manual-verification-tests.mts";
import { type Lockfile, parseLockfile } from "../lib/pnpm-lockfile.mts";
import { diffRootFileReader, type ReadRootFile } from "./affected-lanes.mts";
import {
	changedFiles,
	LANE_DIR,
	type Lane,
	loadLanes,
	matchesAny,
	PROVIDER_LANES,
	type ScopeAnswer,
} from "./ci-lanes.mts";
import {
	createWalker,
	planDependentTests,
	type Repo,
	readRepo,
} from "./dependent-tests.mts";
import type { Workspace } from "./job-scope.mts";

const PLANNED_ROOT_FILES: ReadonlySet<string> = new Set([
	"package.json",
	"pnpm-lock.yaml",
	"pnpm-workspace.yaml",
	"turbo.json",
]);
const CHECKED_ON_EVERY_PULL_REQUEST: ReadonlySet<string> = new Set([
	"test/iac-alchemy-core-boundary.test.ts",
]);
const COVERED_BY_WORKSPACE_TESTS: ReadonlySet<string> = new Set([
	"@hobo/testing-conformance",
]);
const WORKSPACE_FILTER = /--filter(?:=|\s+)["']?(@hobo\/[a-z0-9-]+)/gu;
const WORKSPACE_SCRIPT =
	/--filter(?:=|\s+)(@hobo\/[a-z0-9-]+)\s+run\s+([\w:-]+)/gu;
const REPOSITORY_FILE =
	/(?<![\w./-])(?:apps|examples|packages|test|tools)\/[\w./-]+\.[cm]?[jt]s\b/gu;
const PACKAGE_FILE = /(?<![\w./-])[\w-]+\/[\w./-]+\.[cm]?[jt]s\b/gu;

export type ProviderSuite = Readonly<{
	entries: readonly string[];
	workspaces: ReadonlySet<string>;
}>;

function workspacesBy(repo: Repo, key: (ws: Workspace) => string) {
	return uniqueEntries(repo.workspaces, key, (a, b) => a === b);
}

export function providerSuite(source: string, repo: Repo): ProviderSuite {
	const names = [...source.matchAll(WORKSPACE_FILTER)].flatMap(
		([, name]) => name ?? [],
	);
	const byName = workspacesBy(repo, (ws) => ws.name);
	const directory = (name: string) => {
		const workspace = byName.get(name);
		if (!workspace) throw new Error(`Unknown provider workspace ${name}`);
		return workspace.dir;
	};
	const packageEntries = [...source.matchAll(WORKSPACE_SCRIPT)].flatMap(
		([, name = "", script = ""]) => {
			const dir = directory(name);
			const manifest = JSON.parse(repo.read(`${dir}/package.json`) ?? "{}");
			const command = String(manifest.scripts?.[script] ?? "");
			return [...command.matchAll(PACKAGE_FILE)].map(([path]) =>
				posix.join(dir, path),
			);
		},
	);
	const entries = [
		...[...source.matchAll(REPOSITORY_FILE)].map(([path]) => path),
		...packageEntries,
	].filter((path) => !CHECKED_ON_EVERY_PULL_REQUEST.has(path));
	const missing = entries.find((path) => !repo.files.has(path));
	if (missing) throw new Error(`Missing provider entry ${missing}`);
	const workspaces = new Set(
		names
			.filter((name) => !COVERED_BY_WORKSPACE_TESTS.has(name))
			.map(directory),
	);
	const planned = (path: string) =>
		path.endsWith(".test.ts") &&
		!isManualVerificationTest(path) &&
		[...workspaces].some((dir) => path.startsWith(`${dir}/`));
	return { entries: entries.filter((path) => !planned(path)), workspaces };
}

function resolvedDependencies(lock: Lockfile, dir: string): string | undefined {
	const importer = lock.importers.get(dir);
	if (!importer) return undefined;
	const seen = new Set<string>();
	const queue = [...importer.deps];
	for (let dep = queue.pop(); dep; dep = queue.pop()) {
		const [name, version] = dep;
		if (version.startsWith("link:")) continue;
		const direct = `${name}@${version}`;
		const key = lock.snapshots.has(direct) ? direct : version;
		if (seen.has(key)) continue;
		seen.add(key);
		const snapshot = lock.snapshots.get(key);
		if (!snapshot) throw new Error(`Missing lockfile snapshot ${key}`);
		queue.push(...snapshot.deps);
	}
	return JSON.stringify([
		importer.block,
		[...seen]
			.sort()
			.map((key) => [
				key,
				lock.snapshots.get(key)?.block,
				lock.packages.get(key.replace(/\(.*$/u, "")),
			]),
	]);
}

export function changedImporters(before: string, after: string): Set<string> {
	const base = parseLockfile(before);
	const head = parseLockfile(after);
	if (!base.importers.size || !head.importers.size)
		throw new Error("The lockfile lists no importers");
	const dirs = new Set([...base.importers.keys(), ...head.importers.keys()]);
	if (base.settings !== head.settings) return dirs;
	return new Set(
		[...dirs].filter(
			(dir) =>
				resolvedDependencies(base, dir) !== resolvedDependencies(head, dir),
		),
	);
}

export function providerScope(
	changed: readonly string[],
	repo: Repo,
	readRootFile: ReadRootFile,
	readSuite: (lane: Lane) => string,
): (lane: Lane, matched: readonly string[]) => ScopeAnswer {
	const once = <T,>(compute: () => T) => {
		let value: { result: T } | undefined;
		return () => {
			value ??= { result: compute() };
			return value.result;
		};
	};
	const plan = once(() => planDependentTests(changed, repo, readRootFile));
	const walker = once(() => createWalker(repo, changed));
	const changedSet = new Set(changed);
	const importers = once(() => {
		if (!changedSet.has("pnpm-lock.yaml")) return new Set<string>();
		const before = readRootFile("pnpm-lock.yaml", "base");
		const after = readRootFile("pnpm-lock.yaml", "head");
		if (before === undefined || after === undefined)
			throw new Error("The lockfile is unreadable");
		return changedImporters(before, after);
	});
	const closure = (roots: ReadonlySet<string>) => {
		const byName = workspacesBy(repo, (ws) => ws.name);
		const byDir = workspacesBy(repo, (ws) => ws.dir);
		const seen = new Set(roots);
		for (const dir of seen)
			for (const name of byDir.get(dir)?.dependencies ?? []) {
				const next = byName.get(name)?.dir;
				if (next) seen.add(next);
			}
		return seen;
	};
	const reason = (lane: Lane, matched: readonly string[]) => {
		const tests = plan();
		if (tests.mode === "all") return tests.reason;
		const own = matched.find(
			(path) =>
				!PLANNED_ROOT_FILES.has(path) && walker().ownerOf(path) === undefined,
		);
		if (own) return `${own} changed`;
		const suite = providerSuite(readSuite(lane), repo);
		const workspace = [...tests.full, ...tests.subsets.keys()].find((dir) =>
			suite.workspaces.has(dir),
		);
		if (workspace) return `the change reaches ${workspace}`;
		for (const entry of suite.entries) {
			const input = walker().reaches(entry, changedSet);
			if (input) return `${entry} reaches ${input}`;
		}
		const locked = closure(suite.workspaces);
		const importer = [...importers()].find(
			(dir) => dir === "." || locked.has(dir),
		);
		return importer && `locked dependencies of ${importer} changed`;
	};
	return (lane, matched) => {
		try {
			const needed = reason(lane, matched);
			return needed
				? { needed: true, reason: needed }
				: { needed: false, reason: "the change does not reach this suite" };
		} catch (error) {
			return {
				needed: true,
				reason: `scope failed (${error instanceof Error ? error.message : error}); planned anyway`,
			};
		}
	};
}

export function readProviderSuite(dir: string, lane: Lane): string {
	const script = readFileSync(join(dir, `${lane.id}.sh`), "utf8");
	return script.includes("pricing-check.mts --targets")
		? `${script}\n${readFileSync("scripts/ci/pricing-check.mts", "utf8")}`
		: script;
}

if (import.meta.url === `file://${process.argv[1]}`) {
	const base = /^--base=([0-9a-f]{40})$/u.exec(process.argv[2] ?? "")?.[1];
	const changed = base ? changedFiles(base) : null;
	if (!base || !changed) throw new Error("Expected --base=COMMIT");
	const scope = providerScope(
		changed,
		readRepo(base),
		diffRootFileReader(base),
		(lane) => readProviderSuite(LANE_DIR, lane),
	);
	const answers = loadLanes()
		.filter((lane) => PROVIDER_LANES.has(lane.id))
		.map((lane) => [
			lane.id,
			scope(
				lane,
				changed.filter((path) => matchesAny(path, lane.paths ?? [])),
			),
		]);
	console.log(JSON.stringify(Object.fromEntries(answers)));
}
