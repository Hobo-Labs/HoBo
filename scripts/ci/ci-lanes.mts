import { spawn, spawnSync } from "node:child_process";
import {
	appendFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { isProviderTestInput } from "../lib/manual-verification-tests.mts";
import {
	type SlowTestRun,
	slowTestSummary,
} from "../lib/vitest-slow-test-reporter.ts";
import {
	diffRootFileReader,
	onlyRootTypecheckDependencies,
	onlyRootVerificationScripts,
	type ReadRootFile,
} from "./affected-lanes.mts";
import { diskTree, reach, type Tree } from "./job-scope.mts";
import { networkProbeOption, undeclaredCalls } from "./outside-network.mts";

export type LaneNeeds = Readonly<{
	install: boolean;
	browser: boolean;
	java: boolean;
	docker: boolean;
	github_token: boolean;
	tools_all: boolean;
	tools: readonly string[];
}>;

export type Privilege = Readonly<{
	permissions: Readonly<Record<string, string>>;
}>;

const LANE_VERDICTS = ["tree", "outside"] as const;
export type LaneVerdict = (typeof LANE_VERDICTS)[number];

export type Lane = Readonly<{
	id: string;
	name: string;
	from: string | readonly string[];
	events: readonly string[];
	verdict: LaneVerdict | undefined;
	downloads: readonly string[];
	paths: readonly string[] | undefined;
	turbo: boolean;
	shards: number | undefined;
	seconds: number;
	needs: LaneNeeds;
	privileged: Privilege | null;
	timeout_minutes: number;
	jobs: readonly string[] | undefined;
}>;

export type LaneRun = Readonly<{
	lane: Lane;
	shard?: number | undefined;
	of?: number | undefined;
}>;

export type Bucket = Readonly<{
	name: string;
	lanes: string;
	install: boolean;
	browser: boolean;
	java: boolean;
	docker: boolean;
	tools_all: boolean;
	tools: string;
	relay: RelayRequest;
	timeout: number;
	seconds: number;
	permissions?: string | undefined;
}>;

export type RelayRequest =
	| Readonly<{ os: "linux" }>
	| Readonly<{ github: "ubuntu-latest" }>;

export function relayRequest(docker: boolean): RelayRequest {
	return docker ? { github: "ubuntu-latest" } : { os: "linux" };
}

export type Plan = Readonly<{
	planned: readonly string[];
	skipped: readonly { id: string; reason: string }[];
	buckets: readonly Bucket[];
	privileged: readonly Bucket[];
	wholeWorkspace: boolean;
}>;

export const NOT_NEEDED = 78;
export const LANE_DIR = "scripts/ci/lanes";
const DEFAULT_NEEDS: LaneNeeds = {
	install: true,
	browser: false,
	java: false,
	docker: false,
	github_token: false,
	tools_all: false,
	tools: [],
};

export function globToRegExp(glob: string): RegExp {
	let out = "";
	for (let i = 0; i < glob.length; i++) {
		const c = glob[i] ?? "";
		if (c === "*") {
			if (glob[i + 1] === "*") {
				const slash = glob[i + 2] === "/";
				out += slash ? "(?:.*/)?" : ".*";
				i += slash ? 2 : 1;
			} else out += "[^/]*";
		} else if (c === "?") out += "[^/]";
		else if (c === "{") {
			const end = glob.indexOf("}", i);
			const alternatives = glob.slice(i + 1, end).split(",");
			out += `(?:${alternatives.map((a) => a.replace(/[.+^$()|[\]\\]/g, "\\$&")).join("|")})`;
			i = end;
		} else out += c.replace(/[.+^$()|[\]\\]/g, "\\$&");
	}
	return new RegExp(`^${out}$`, "u");
}

const compiledGlobs = new Map<string, RegExp>();

function compiledGlob(glob: string): RegExp {
	let pattern = compiledGlobs.get(glob);
	if (!pattern) {
		pattern = globToRegExp(glob);
		compiledGlobs.set(glob, pattern);
	}
	return pattern;
}

export function matchesAny(file: string, globs: readonly string[]): boolean {
	let matched = false;
	for (const glob of globs) {
		const negated = glob.startsWith("!");
		if (compiledGlob(negated ? glob.slice(1) : glob).test(file))
			matched = !negated;
	}
	return matched;
}

type Json =
	| string
	| number
	| boolean
	| null
	| readonly Json[]
	| Readonly<{ [key: string]: Json }>;

type RawLane = Readonly<{
	id?: Json;
	name?: Json;
	from?: Json;
	events?: Json;
	verdict?: Json;
	downloads?: Json;
	paths?: Json;
	turbo?: Json;
	shards?: Json;
	seconds?: Json;
	needs?: RawNeeds | null;
	privileged?: Readonly<{
		permissions?: Readonly<{ [scope: string]: Json }>;
	}> | null;
	timeout_minutes?: Json;
	jobs?: Json;
}>;
type RawNeeds = Readonly<{ [K in keyof LaneNeeds]?: Json }>;

function strings(value: Json | undefined): string[] | undefined {
	return Array.isArray(value) ? value.map(String) : undefined;
}

function parseNeeds(raw: RawNeeds | null | undefined): LaneNeeds {
	const flag = (key: Exclude<keyof LaneNeeds, "tools">) =>
		raw?.[key] === undefined ? DEFAULT_NEEDS[key] : raw[key] === true;
	return {
		install: flag("install"),
		browser: flag("browser"),
		java: flag("java"),
		docker: flag("docker"),
		github_token: flag("github_token"),
		tools_all: flag("tools_all"),
		tools: strings(raw?.tools) ?? [],
	};
}

function parsePrivilege(raw: RawLane["privileged"]): Privilege | null {
	if (!raw?.permissions) return null;
	return {
		permissions: Object.fromEntries(
			Object.entries(raw.permissions).map(([scope, level]) => [
				scope,
				String(level),
			]),
		),
	};
}

export const BUCKET_PERMISSIONS = new Map([
	["contents", "read"],
	["packages", "read"],
]);

export function elevated(lane: Lane): boolean {
	return Object.entries(lane.privileged?.permissions ?? {}).some(
		([scope, level]) =>
			level !== "none" && BUCKET_PERMISSIONS.get(scope) !== level,
	);
}

function positive(value: Json | undefined, fallback: number): number {
	const number = Number(value ?? fallback);
	return Number.isFinite(number) && number > 0 ? number : fallback;
}

export function parseLane(text: string, file: string): Lane {
	const raw: RawLane = JSON.parse(text);
	const id = String(raw.id ?? "");
	if (!/^[a-z0-9][a-z0-9-]*$/u.test(id))
		throw new Error(`${file}: lane id must be kebab-case`);
	if (`${id}.json` !== file.split("/").at(-1))
		throw new Error(`${file}: file name must be <id>.json`);
	const events = strings(raw.events);
	if (!events) throw new Error(`${file}: events must be a list`);
	const verdict = LANE_VERDICTS.find((known) => known === raw.verdict);
	if (raw.verdict !== undefined && !verdict)
		throw new Error(`${file}: verdict must be "tree" or "outside"`);
	if (
		!verdict &&
		events.includes("pull_request") &&
		!events.includes("merge_group")
	)
		throw new Error(
			`${file}: a pull request lane outside merge groups must declare its verdict: "tree" when only the tested tree decides it, or "outside" when a live service, an advisory feed or pull request metadata can change it`,
		);
	const shards = raw.shards === undefined ? undefined : Number(raw.shards);
	if (
		shards !== undefined &&
		!(Number.isInteger(shards) && shards >= 1 && shards <= 16)
	)
		throw new Error(`${file}: shards must be 1..16`);
	return {
		id,
		name: raw.name === undefined ? id : String(raw.name),
		from: strings(raw.from) ?? String(raw.from ?? ""),
		events,
		verdict,
		downloads: strings(raw.downloads) ?? [],
		paths: strings(raw.paths),
		turbo: raw.turbo === true,
		shards,
		seconds: positive(raw.seconds, 60),
		needs: parseNeeds(raw.needs),
		privileged: parsePrivilege(raw.privileged),
		timeout_minutes: positive(raw.timeout_minutes, 20),
		jobs: strings(raw.jobs),
	};
}

export function loadLanes(dir = LANE_DIR): Lane[] {
	return readdirSync(dir)
		.filter((f) => f.endsWith(".json"))
		.sort()
		.map((f) => parseLane(readFileSync(join(dir, f), "utf8"), join(dir, f)));
}

export type ScopeAnswer = Readonly<{
	needed: boolean;
	shards?: number[] | undefined;
	wholeWorkspace?: boolean;
	reason: string;
}>;
export type ScopeRunner = (lane: Lane) => ScopeAnswer;

const PR_TREE_DELTA_LANES: ReadonlySet<string> = new Set([
	"scripts-tests",
	"workspace-tests",
]);

const EMPTY_DIFF_SKIPS: ReadonlySet<string> = new Set([
	...PR_TREE_DELTA_LANES,
	"release-integration",
	"typecheck-dependents",
]);

function prTreeDeltaBase(
	env: NodeJS.ProcessEnv,
	lane: Lane,
): string | undefined {
	return env.EVENT_NAME === "merge_group" && PR_TREE_DELTA_LANES.has(lane.id)
		? env.CI_VERIFIED_PR_BASE || undefined
		: undefined;
}

function laneBaseEnv(env: NodeJS.ProcessEnv, lane: Lane): NodeJS.ProcessEnv {
	const base = prTreeDeltaBase(env, lane);
	return base ? { ...env, CI_BASE: base } : env;
}

export function shellScope(dir: string, env: NodeJS.ProcessEnv): ScopeRunner {
	const verifiedDiff =
		env.EVENT_NAME === "merge_group" && env.CI_VERIFIED_PR_BASE
			? changedFiles(env.CI_VERIFIED_PR_BASE)
			: null;
	const scopeEnv =
		verifiedDiff === null ? { ...env, CI_VERIFIED_PR_BASE: "" } : env;
	return (lane) => {
		if (verifiedDiff?.length === 0 && prTreeDeltaBase(scopeEnv, lane))
			return { needed: false, reason: "the successful PR tested this tree" };
		const script = join(dir, `${lane.id}.scope.sh`);
		if (!existsSync(script)) return { needed: true, reason: "no scope script" };
		const result = spawnSync("bash", ["--", script], {
			encoding: "utf8",
			env: { ...laneBaseEnv(scopeEnv, lane), LANE_ID: lane.id },
			timeout: 120_000,
		});
		const shardLine = /^shards=(\[[0-9, ]*\])$/mu.exec(result.stdout ?? "");
		const shards = shardLine?.[1]
			? (JSON.parse(shardLine[1]) as number[])
			: undefined;
		const said =
			`${result.stdout ?? ""}${result.stderr ?? ""}`
				.trim()
				.split("\n")
				.at(-1) ?? "";
		if (result.status === NOT_NEEDED)
			return { needed: false, reason: said || "scope: not needed" };
		if (result.status === 0)
			return {
				needed: true,
				shards,
				wholeWorkspace: /^whole-workspace=true$/mu.test(result.stdout ?? ""),
				reason: said,
			};
		return {
			needed: true,
			reason: `scope failed (${result.status ?? result.signal}); planned anyway`,
		};
	};
}

export type PlanInput = Readonly<{
	lanes: readonly Lane[];
	event: string;
	changed: readonly string[] | null;
	readRootFile?: ReadRootFile | undefined;
	attestedJobs: readonly string[];
	scope: ScopeRunner;
	targetSeconds: number;
	maxBuckets: number;
	cpus: number;
}>;

export function bucketCost(runs: readonly LaneRun[], cpus: number): number {
	let serial = 0;
	let longest = 0;
	let total = 0;
	for (const { lane } of runs) {
		total += lane.seconds;
		if (lane.turbo) serial += lane.seconds;
		else longest = Math.max(longest, lane.seconds);
	}
	return Math.max(serial, longest, total / Math.max(1, cpus));
}

function runId(run: LaneRun): string {
	return run.shard === undefined
		? run.lane.id
		: `${run.lane.id}:${run.shard}/${run.of ?? run.lane.shards ?? 1}`;
}

export function mergePermissions(
	privileges: readonly Privilege[],
): Privilege | undefined {
	if (privileges.length === 0) return undefined;
	const rank = (v: string) => (v === "write" ? 2 : v === "read" ? 1 : 0);
	const permissions = new Map<string, string>();
	for (const privilege of privileges)
		for (const [scope, level] of Object.entries(privilege.permissions))
			if (rank(level) > rank(permissions.get(scope) ?? "none"))
				permissions.set(scope, level);
	return { permissions: Object.fromEntries(permissions) };
}

function jobTools(runs: readonly LaneRun[]): string {
	if (runs.some(({ lane }) => lane.needs.tools_all)) return "all";
	const tools = new Set<string>();
	for (const { lane } of runs) {
		for (const tool of lane.needs.tools ?? []) tools.add(tool);
	}
	return [...tools].sort().join(" ");
}

function toBucket(
	name: string,
	runs: readonly LaneRun[],
	cpus: number,
	permissions?: Privilege,
): Bucket {
	const any = (key: Exclude<keyof LaneNeeds, "tools">) =>
		runs.some(({ lane }) => lane.needs[key]);
	const bucket = {
		name,
		lanes: runs.map(runId).join(","),
		install: any("install"),
		browser: any("browser"),
		java: any("java"),
		docker: any("docker"),
		tools_all: any("tools_all"),
		tools: jobTools(runs),
		relay: relayRequest(any("docker")),
		timeout: Math.max(...runs.map(({ lane }) => lane.timeout_minutes)) + 5,
		seconds: Math.round(bucketCost(runs, cpus)),
	};
	return permissions
		? { ...bucket, permissions: JSON.stringify(permissions.permissions) }
		: bucket;
}

export function packBuckets(
	runs: readonly LaneRun[],
	targetSeconds: number,
	maxBuckets: number,
	cpus: number,
): LaneRun[][] {
	if (runs.length === 0) return [];
	const total = runs.reduce((sum, { lane }) => sum + lane.seconds, 0);
	const target = Math.max(targetSeconds, total / cpus / maxBuckets);
	const sorted = [...runs].sort(
		(a, b) =>
			b.lane.seconds - a.lane.seconds || runId(a).localeCompare(runId(b)),
	);
	const buckets: LaneRun[][] = [];
	for (const run of sorted) {
		const candidates = buckets
			.map((bucket) => ({ bucket, cost: bucketCost([...bucket, run], cpus) }))
			.sort((a, b) => a.cost - b.cost);
		const compatible = candidates.find(
			({ bucket, cost }) =>
				cost <= target &&
				bucket.every(({ lane }) => lane.needs.docker === run.lane.needs.docker),
		);
		const [cheapest] = candidates;
		if (compatible) compatible.bucket.push(run);
		else if (buckets.length < maxBuckets) buckets.push([run]);
		else if (cheapest) cheapest.bucket.push(run);
		else throw new Error("At least one lane bucket is required");
	}
	return buckets;
}

export function onlyProviderTests(files: readonly string[]): boolean {
	return (
		files.some(isProviderTestInput) &&
		files.every((path) => {
			if (
				!isProviderTestInput(path) &&
				path !== ".github/workflows/aws-emulator.yml"
			)
				return false;
			try {
				return lstatSync(path).isFile() && readFileSync(path).length > 0;
			} catch {
				return false;
			}
		})
	);
}

export function unrelatedCliInputs(
	lane: Lane,
	paths: readonly string[],
	previousManifest?: (file: string) => string,
	readTree: () => Tree = diskTree,
): boolean {
	if (
		![
			"pricing-gate",
			"aws-emulator",
			"cloudflare-container",
			"cloudflare-workerd",
		].includes(lane.id) ||
		!lane.paths
	)
		return false;
	const patterns = lane.paths;
	const matches = paths.filter((path) => matchesAny(path, patterns));
	if (previousManifest && matches.length !== paths.length) return false;
	if (!matches.length) return false;
	try {
		for (const path of matches) {
			if (
				/^packages\/internal\/core\/(?:commands|cli-shell|codegen|app-build|app-loader|app-scaffold|deployment-client)\/(?:src|agent-docs|test)\//u.test(
					path,
				)
			)
				continue;
			if (!previousManifest || !path.endsWith("/package.json")) return false;
			const previous = JSON.parse(previousManifest(path));
			const current = JSON.parse(readFileSync(path, "utf8"));
			for (const manifest of [previous, current]) {
				if (!manifest?.name) return false;
				for (const key of [
					"description",
					"keywords",
					"homepage",
					"repository",
					"bugs",
					"contributors",
				])
					delete manifest[key];
			}
			if (JSON.stringify(previous) !== JSON.stringify(current)) return false;
		}
		const tree = readTree();
		const script = readFileSync(join(LANE_DIR, `${lane.id}.sh`), "utf8");
		const filters = [...script.matchAll(/--filter(?:=|\s+)(\S+)/gu)];
		if (filters.length !== script.split("--filter").length - 1) return false;
		if (!filters.length) return false;
		const roots: string[] = [];
		for (const [, name] of filters) {
			const workspace = tree.workspaces.find((w) => w.name === name);
			if (!workspace) return false;
			roots.push(`${workspace.dir}/package.json`);
		}
		if (previousManifest) {
			const composition = tree.workspaces.find(
				(w) => w.name === "@hobo/rivet-composition",
			);
			if (!composition) return false;
			roots.push(`${composition.dir}/package.json`);
		}
		const graph = reach(roots, tree);
		if ("unscoped" in graph) return false;
		const names = new Set(tree.workspaces.map((ws) => ws.name));
		if (
			tree.workspaces.some(
				(ws) =>
					graph.dirs.has(ws.dir) &&
					ws.dependencies.some(
						(dep) =>
							(dep.startsWith("@hobo/") || dep.startsWith("@hobo-labs/")) &&
							!names.has(dep),
					),
			)
		)
			return false;
		return matches.every((path) => {
			const owner = tree.workspaces.find((w) => path.startsWith(`${w.dir}/`));
			return (
				tree.isFile(path) && owner !== undefined && !graph.dirs.has(owner.dir)
			);
		});
	} catch {
		return false;
	}
}

export function providerInputs(
	changed: readonly string[],
	read?: ReadRootFile,
): readonly string[] {
	if (!read) return changed;
	return changed.filter((path) => {
		if (path === "turbo.json") return !onlyRootTypecheckDependencies(read);
		if (path === "package.json") return !onlyRootVerificationScripts(read);
		return true;
	});
}

export function matchesLaneInputs(
	lane: Lane,
	changed: readonly string[],
	providerChanges: readonly string[] = changed,
): boolean {
	const files = [
		"aws-emulator",
		"cloudflare-workerd",
		"cloudflare-container",
	].includes(lane.id)
		? providerChanges
		: changed;
	return files.some((path) => matchesAny(path, lane.paths ?? []));
}

export const REFRESHED_MERGE_GROUP = "merge_group_refreshed";

export function runsPullRequestLanes(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return (
		env.EVENT_NAME === "pull_request" ||
		(env.EVENT_NAME === "merge_group" && env.HOBO_CI_QUEUE_REFRESH === "true")
	);
}

function runsOn(lane: Lane, event: string): boolean {
	return event === REFRESHED_MERGE_GROUP
		? lane.events.includes("merge_group") ||
				(lane.events.includes("pull_request") && lane.verdict === "tree")
		: lane.events.includes(event);
}

export function plan(input: PlanInput): Plan {
	const coversPullRequest =
		input.event === "pull_request" || input.event === REFRESHED_MERGE_GROUP;
	const skipped: { id: string; reason: string }[] = [];
	const selected: LaneRun[] = [];
	let wholeWorkspace = false;
	const providerChanges =
		coversPullRequest && input.changed
			? providerInputs(input.changed, input.readRootFile)
			: undefined;
	const unchangedMergeGroup =
		input.event.startsWith("merge_group") && input.changed?.length === 0;
	for (const lane of input.lanes) {
		if (!runsOn(lane, input.event)) continue;
		if (unchangedMergeGroup && EMPTY_DIFF_SKIPS.has(lane.id)) {
			skipped.push({ id: lane.id, reason: "merge-group tree equals its base" });
			continue;
		}
		const covered =
			(lane.jobs ?? []).length > 0 &&
			(lane.jobs ?? []).every((job) => input.attestedJobs.includes(job));
		if (covered) {
			skipped.push({
				id: lane.id,
				reason: "covered by a verified signed local run",
			});
			continue;
		}
		if (
			input.changed &&
			lane.paths &&
			!matchesLaneInputs(lane, input.changed, providerChanges)
		) {
			skipped.push({
				id: lane.id,
				reason: "no changed file matches its paths",
			});
			continue;
		}
		const answer = input.scope(lane);
		if (!answer.needed) {
			skipped.push({ id: lane.id, reason: answer.reason });
			continue;
		}
		if (lane.id === "workspace-tests")
			wholeWorkspace = !answer.shards || answer.wholeWorkspace === true;
		if (lane.shards === undefined) {
			selected.push({ lane });
			continue;
		}
		const all = Array.from({ length: lane.shards }, (_, i) => i);
		const chosen = (answer.shards ?? all).filter((i) => all.includes(i));
		if (chosen.length === 0)
			skipped.push({ id: lane.id, reason: "scope planned no shards" });
		for (const shard of chosen)
			selected.push({
				lane,
				shard,
				of: answer.shards ? chosen.length : lane.shards,
			});
	}
	const covered = new Set<string>();
	if (
		coversPullRequest &&
		input.changed &&
		selected.some(({ lane }) => lane.id === "workspace-tests")
	) {
		let tree: Tree | undefined;
		const readTree = () => (tree ??= diskTree());
		for (const lane of new Set(selected.map((run) => run.lane))) {
			if (unrelatedCliInputs(lane, input.changed, undefined, readTree))
				covered.add(lane.id);
		}
	}
	if (
		coversPullRequest &&
		input.changed &&
		selected.some(({ lane }) => lane.id === "workspace-tests") &&
		onlyProviderTests(input.changed)
	) {
		covered.add("pricing-gate");
		if (
			!input.changed.some(
				(file) =>
					file === ".github/workflows/aws-emulator.yml" ||
					file.startsWith("packages/internal/providers/cloud/aws-yard/"),
			)
		)
			covered.add("aws-emulator");
		if (
			!input.changed.some((file) =>
				file.startsWith("packages/internal/providers/cloud/cloudflare-yard/"),
			)
		) {
			covered.add("cloudflare-container");
			covered.add("cloudflare-workerd");
		}
	}
	const runs = selected.filter(({ lane }) => !covered.has(lane.id));
	for (const id of covered)
		if (selected.some(({ lane }) => lane.id === id))
			skipped.push({
				id,
				reason:
					"workspace tests cover the matching inputs outside this integration",
			});
	const standard = runs.filter(({ lane }) => !elevated(lane));
	const privileged = runs.filter(({ lane }) => elevated(lane));
	const buckets = packBuckets(
		standard,
		input.targetSeconds,
		input.maxBuckets,
		input.cpus,
	).map((bucket, i) =>
		withinQueue(toBucket(`lanes-${i + 1}`, bucket, input.cpus), input.event),
	);
	return {
		planned: runs.map(runId),
		wholeWorkspace,
		skipped,
		buckets,
		privileged:
			privileged.length === 0
				? []
				: [
						withinQueue(
							toBucket(
								"privileged",
								privileged,
								input.cpus,
								mergePermissions(
									privileged
										.map((run) => run.lane.privileged)
										.filter((p): p is Privilege => p !== null),
								),
							),
							input.event,
						),
					],
	};
}

export function laneEnv(env: NodeJS.ProcessEnv, lane: Lane): NodeJS.ProcessEnv {
	const scoped = laneBaseEnv(env, lane);
	return lane.needs.github_token
		? { ...scoped }
		: Object.fromEntries(
				Object.entries(scoped).filter(([name]) => !name.endsWith("_TOKEN")),
			);
}

const RULESET_FILE = new URL(
	"../../.github/rulesets/main.json",
	import.meta.url,
);

export function mergeQueueTimeoutMinutes(): number {
	const ruleset: {
		rules: {
			type: string;
			parameters?: { check_response_timeout_minutes?: number };
		}[];
	} = JSON.parse(readFileSync(RULESET_FILE, "utf8"));
	const minutes = ruleset.rules.find((rule) => rule.type === "merge_queue")
		?.parameters?.check_response_timeout_minutes;
	if (!minutes || !Number.isInteger(minutes) || minutes < 1)
		throw new Error(
			".github/rulesets/main.json records no merge queue check timeout",
		);
	return minutes;
}

export const RUN_LIMIT_SECONDS = 300;
export const BUCKET_SETUP_SECONDS = 120;
export const LANE_BUDGET_SECONDS = RUN_LIMIT_SECONDS - BUCKET_SETUP_SECONDS;
export const MAX_BUCKETS = 16;

export function overBudget(
	buckets: readonly Bucket[],
	budget: number,
): readonly Bucket[] {
	return buckets.filter((bucket) => bucket.seconds > budget);
}

function withinQueue(bucket: Bucket, event: string): Bucket {
	return event.startsWith("merge_group")
		? {
				...bucket,
				timeout: Math.min(bucket.timeout, mergeQueueTimeoutMinutes()),
			}
		: bucket;
}

export function changedFiles(base: string): string[] | null {
	if (!/^[0-9a-f]{40}$/u.test(base)) return null;
	const trees = spawnSync(
		"git",
		["rev-parse", "--verify", "--end-of-options", `${base}^{commit}`],
		{
			encoding: "utf8",
		},
	);
	if (trees.status !== 0) return null;
	const diff = spawnSync(
		"git",
		[
			"diff",
			"--name-only",
			"--no-renames",
			"--ignore-submodules=none",
			"-z",
			"--end-of-options",
			base,
			"HEAD",
		],
		{
			encoding: "utf8",
			maxBuffer: 64 * 1024 * 1024,
		},
	);
	if (diff.status !== 0) return null;
	return diff.stdout.split("\0").filter(Boolean);
}

function arg(args: readonly string[], name: string, fallback = ""): string {
	const hit = args.find((a) => a.startsWith(`--${name}=`));
	return hit === undefined ? fallback : hit.slice(name.length + 3);
}

function output(name: string, value: string): void {
	const file = process.env.GITHUB_OUTPUT;
	if (file) appendFileSync(file, `${name}=${value}\n`);
}

function summary(text: string): void {
	const file = process.env.GITHUB_STEP_SUMMARY;
	if (file) appendFileSync(file, `${text}\n`);
}

export const PROVIDER_LANES: ReadonlySet<string> = new Set([
	"aws-emulator",
	"cloudflare-container",
	"cloudflare-workerd",
	"pricing-gate",
]);

export function providerAnswers(
	base: string,
	script = "scripts/ci/provider-scope.mts",
): ScopeRunner {
	let answers: ReadonlyMap<string, ScopeAnswer> | undefined;
	const read = () => {
		const result = spawnSync(
			process.execPath,
			["--no-warnings", "--", script, `--base=${base}`],
			{ encoding: "utf8", timeout: 120_000 },
		);
		try {
			if (result.status !== 0) return new Map<string, ScopeAnswer>();
			return new Map(
				Object.entries(
					JSON.parse(result.stdout) as Record<string, ScopeAnswer>,
				),
			);
		} catch {
			return new Map<string, ScopeAnswer>();
		}
	};
	return (lane) => {
		answers ??= read();
		const answer = answers.get(lane.id);
		return answer?.needed === false
			? answer
			: {
					needed: true,
					reason: answer?.reason ?? "provider scope failed; planned anyway",
				};
	};
}

function planCommand(args: readonly string[]): number {
	const laneDir = arg(args, "dir", LANE_DIR);
	const coalesced = new Set<string>();
	if (args.includes("--coalesce-state-machines"))
		coalesced.add("state-machine-verification");
	if (args.includes("--coalesce-release-integration"))
		coalesced.add("release-integration");
	const lanes = loadLanes(laneDir).map((lane) =>
		coalesced.has(lane.id) && lane.shards
			? { ...lane, shards: 1, seconds: lane.seconds * lane.shards }
			: lane,
	);
	const base = arg(args, "base", process.env.CI_BASE ?? "");
	const attested = JSON.parse(
		arg(args, "attested-jobs", "[]") || "[]",
	) as string[];
	const targetSeconds = Number(
		arg(args, "target-seconds", String(LANE_BUDGET_SECONDS)),
	);
	const changed = changedFiles(base);
	const readRootFile = diffRootFileReader(base);
	const shell = shellScope(laneDir, { ...process.env, CI_BASE: base });
	const provider = providerAnswers(base);
	const result = plan({
		lanes,
		event: arg(args, "event", process.env.EVENT_NAME ?? ""),
		changed,
		readRootFile,
		attestedJobs: attested,
		scope: (lane) =>
			changed && PROVIDER_LANES.has(lane.id) ? provider(lane) : shell(lane),
		targetSeconds,
		maxBuckets: Number(arg(args, "max-buckets", String(MAX_BUCKETS))),
		cpus: Number(arg(args, "cpus", "4")),
	});
	output("buckets", JSON.stringify(result.buckets));
	output("privileged", JSON.stringify(result.privileged));
	output("planned", JSON.stringify(result.planned));
	output("any", String(result.buckets.length > 0));
	output("any-privileged", String(result.privileged.length > 0));
	const slow = overBudget(
		[...result.buckets, ...result.privileged],
		targetSeconds,
	);
	for (const bucket of slow)
		process.stderr.write(
			`::warning::${bucket.name} plans ${bucket.seconds}s of lanes, over the ${targetSeconds}s bucket packing target (${bucket.lanes})\n`,
		);
	summary(
		[
			"### Planned lanes",
			"",
			"| bucket | lanes | relay | est. s |",
			"|---|---|---|---|",
			...[...result.buckets, ...result.privileged].map(
				(b) =>
					`| ${b.name} | ${b.lanes} | ${Object.entries(b.relay)
						.map(([key, value]) => `${key}: ${value}`)
						.join(", ")} | ${b.seconds} |`,
			),
			"",
			"<details><summary>Not planned</summary>",
			"",
			...result.skipped.map((s) => `- \`${s.id}\`: ${s.reason}`),
			"",
			"</details>",
		].join("\n"),
	);
	process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
	return 0;
}

export type LaneResult = Readonly<{
	id: string;
	status: "passed" | "failed" | "not-needed";
	code: number;
	seconds: number;
}>;

function workspaceBatchRuns(list: readonly string[]): string[] {
	const workspace = list.filter((run) =>
		/^workspace-tests:\d+\/\d+$/u.test(run),
	);
	const count = workspace[0]?.split("/")[1];
	return (workspace.length > 1 || workspace[0] === "workspace-tests:0/1") &&
		workspace.every((run) => run.split("/")[1] === count)
		? workspace
		: [];
}

export function estimateFabricExecution(
	input: Readonly<{
		seconds?: (run: string) => number | undefined;
		list: readonly string[];
		lanes: ReadonlyMap<string, Lane>;
		workers: number;
		workspaceWorkers: number;
	}>,
) {
	const { list, lanes, workers, workspaceWorkers } = input;
	const laneFor = (run: string) => lanes.get(run.split(":")[0] ?? "");
	const serialRuns = list.filter((run) => laneFor(run)?.turbo === true);
	const workspace = new Set(workspaceBatchRuns(serialRuns));
	const seconds = (run: string) =>
		input.seconds?.(run) ?? laneFor(run)?.seconds ?? 0;
	const workerPoolSeconds = (work: readonly number[], capacity: number) => {
		const loads = Array<number>(
			Math.max(1, Math.min(work.length, capacity)),
		).fill(0);
		for (const duration of work) {
			const firstFree = loads.indexOf(Math.min(...loads));
			loads[firstFree] = (loads[firstFree] ?? 0) + duration;
		}
		return Math.max(...loads);
	};
	const serial =
		serialRuns
			.filter((run) => !workspace.has(run))
			.reduce((sum, run) => sum + seconds(run), 0) +
		workerPoolSeconds([...workspace].map(seconds), workspaceWorkers);
	const independent = workerPoolSeconds(
		list
			.filter((run) => !laneFor(run)?.turbo)
			.map(seconds)
			.sort((a, b) => b - a),
		workers,
	);
	return { seconds: Math.max(serial, independent), serial, independent };
}

function completedSuites(report: string): string[] {
	if (!report.endsWith("\n")) return [];
	return report.split("\n").filter((name) => /^@hobo\/[a-z0-9-]+$/u.test(name));
}

function runOne(
	run: string,
	dir: string,
	root: string,
	{
		workspaceBatch,
		pricingRivetPassed,
		suites = [],
		onPassed,
		pricingRivetAssigned,
	}: {
		workspaceBatch?: string;
		pricingRivetPassed?: boolean;
		suites?: readonly string[];
		pricingRivetAssigned?: boolean;
		onPassed?: ((report: string) => void) | undefined;
	} = {},
): Promise<LaneResult> {
	const [id, shardSpec] = run.split(":");
	const [shard, shards] = (shardSpec ?? "").split("/");
	const laneId = id ?? run;
	const slug = run.replace(/[:/]/gu, "-");
	const tmp = join(root, "tmp", slug);
	const artifacts = join(root, "artifacts", slug);
	mkdirSync(tmp, { recursive: true });
	mkdirSync(artifacts, { recursive: true });
	const lane = parseLane(
		readFileSync(join(dir, `${laneId}.json`), "utf8"),
		join(dir, `${laneId}.json`),
	);
	const log = join(root, `${slug}.log`);
	const networkLog = join(tmp, "outside-network.log");
	rmSync(networkLog, { force: true });
	const env: NodeJS.ProcessEnv = {
		...laneEnv(process.env, lane),
		...(lane.verdict === "tree" && {
			NODE_OPTIONS: [process.env.NODE_OPTIONS, networkProbeOption(networkLog)]
				.filter(Boolean)
				.join(" "),
		}),
		LANE_ID: laneId,
		HOBO_SLOW_TESTS_FILE: slowTestsFile(root),
		LANE_TMP: tmp,
		JAVA_TOOL_OPTIONS: [
			process.env.JAVA_TOOL_OPTIONS,
			`-Djava.io.tmpdir=${tmp}`,
		]
			.filter(Boolean)
			.join(" "),
		LANE_ARTIFACTS: artifacts,
		WORKSPACE_SHARD_BATCH: workspaceBatch ?? "",
		HOBO_PRICING_RIVET_ASSIGNED: pricingRivetAssigned ? "1" : "",
		HOBO_PRICING_RIVET_PASSED: pricingRivetPassed ? "1" : "",
		HOBO_REPORT_WORKSPACE_SUITES: onPassed ? "1" : "",
		HOBO_PRICING_EXCLUSIONS:
			run === "pricing-gate:0/2"
				? suites.map((name) => `--filter=!${name}`).join(" ")
				: "",
		HOBO_WORKSPACE_SUITES: run === "pr-affected" ? suites.join(" ") : "",
	};
	if (shardSpec !== undefined) {
		env.LANE_SHARD = shard;
		env.LANE_SHARDS = shards || String(lane.shards ?? 1);
	}
	const started = Date.now();
	return new Promise((resolve) => {
		const child = spawn("bash", ["--", join(dir, `${laneId}.sh`)], {
			env,
			stdio: ["ignore", "pipe", "pipe", onPassed ? "pipe" : "ignore"],
		});
		let report = "";
		child.stdio[3]?.on("data", (chunk: Buffer) => {
			report += chunk.toString();
		});
		const timer = setTimeout(
			() => child.kill("SIGTERM"),
			lane.timeout_minutes * 60_000,
		);
		child.stdout?.on("data", (chunk: Buffer) => appendFileSync(log, chunk));
		child.stderr?.on("data", (chunk: Buffer) => appendFileSync(log, chunk));
		child.on("close", (code, signal) => {
			clearTimeout(timer);
			const outside = undeclaredCalls(networkLog, lane.downloads);
			const misdeclared =
				outside.length > 0 && process.env.EVENT_NAME === "pull_request";
			const finished = code ?? (signal ? 124 : 1);
			const exit = finished === 0 && misdeclared ? 1 : finished;
			const status =
				exit === 0 ? "passed" : exit === NOT_NEEDED ? "not-needed" : "failed";
			if (status === "passed") onPassed?.(report);
			const text = existsSync(log) ? readFileSync(log, "utf8") : "";
			process.stdout.write(
				`::group::${status === "failed" ? "❌" : status === "passed" ? "✅" : "➖"} ${lane.name} (${run}) ${Math.round((Date.now() - started) / 1000)}s\n${text}\n::endgroup::\n`,
			);
			if (outside.length > 0)
				process.stdout.write(
					`::${misdeclared ? "error" : "warning"} title=lane ${run} reached outside hosts::${outside.map(({ host, source }) => `${host} from ${source}`).join("; ")}. ${lane.id}.json declares its verdict "tree". Fake the call, declare the verdict "outside", or list the host in "downloads" when the content is checked against a pinned digest.\n`,
				);
			if (status === "failed")
				process.stdout.write(
					`::error title=lane ${run} failed::${lane.name} exited ${exit}\n`,
				);
			resolve({
				id: run,
				status,
				code: exit,
				seconds: Math.round((Date.now() - started) / 1000),
			});
		});
	});
}

const slowTestsFile = (root: string): string => join(root, "slow-tests.jsonl");

function summarizeSlowTests(root: string): void {
	const file = slowTestsFile(root);
	if (!existsSync(file)) return;
	const runs = readFileSync(file, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as SlowTestRun);
	summary(slowTestSummary(runs, process.cwd()));
}

export async function runLanes(
	list: readonly string[],
	dir: string,
	root: string,
	jobs: number,
	isTurbo: (run: string) => boolean,
	parallelWorkspace = false,
	options: {
		readonly estimate?: (run: string) => number;
		readonly stopOnFailure?: boolean;
		readonly assignment?: { suites: string[]; rivet: boolean } | undefined;
	} = {},
): Promise<LaneResult[]> {
	const { estimate = () => 0, stopOnFailure = false } = options;
	const serial = list.filter(isTurbo);
	const parallel = list
		.filter((run) => !isTurbo(run))
		.sort((left, right) => estimate(right) - estimate(left));
	const results: LaneResult[] = [];
	const workspace = parallelWorkspace ? workspaceBatchRuns(serial) : [];
	const rivetCheck = "pricing-gate:1/2";
	const pricingFirst =
		runsPullRequestLanes() &&
		workspace.length > 0 &&
		serial.includes(rivetCheck);
	if (pricingFirst)
		serial.sort((a, b) => Number(b === rivetCheck) - Number(a === rivetCheck));
	const workspaceCount = workspace[0]?.split("/")[1];
	const batch = workspaceCount
		? `${workspace.map((run) => run.split(/[:/]/u)[1]).join(",")}/${workspaceCount}`
		: undefined;
	let failed = false;
	const record = (result: LaneResult) => {
		results.push(result);
		if (result.status === "failed") failed = true;
	};
	const serialDone = (async () => {
		let suites: string[] = options.assignment?.suites ?? [];
		const collect =
			runsPullRequestLanes() &&
			(options.assignment ||
				serial.includes("pricing-gate:0/2") ||
				serial.includes("pr-affected"))
				? (report: string) => {
						suites = completedSuites(report);
						if (options.assignment)
							writeFileSync(
								join(root, "passed-suites.json"),
								JSON.stringify(suites),
							);
					}
				: undefined;
		for (const run of serial) {
			if (stopOnFailure && failed) break;
			if (batch && workspace.includes(run)) {
				if (run === workspace[0]) {
					const covered =
						pricingFirst &&
						results.some((r) => r.id === rivetCheck && r.status === "passed");
					if (covered)
						console.log(
							"The Alchemy Rivet provider suite passed in pricing. The workspace batch retains separate composition coverage.",
						);
					const result = await runOne(run, dir, root, {
						workspaceBatch: batch,
						pricingRivetPassed: covered,
						pricingRivetAssigned: options.assignment?.rivet ?? false,
						onPassed: collect,
					});
					for (const id of workspace) record({ ...result, id });
				}
			} else {
				record(await runOne(run, dir, root, { suites }));
			}
		}
	})();
	const queue = [...parallel];
	const workers = Array.from(
		{ length: Math.max(1, Math.min(jobs, queue.length)) },
		async () => {
			while (!stopOnFailure || !failed) {
				const run = queue.shift();
				if (run === undefined) return;
				record(await runOne(run, dir, root));
			}
		},
	);
	await Promise.all([serialDone, ...workers]);
	return results;
}

async function runCommand(args: readonly string[]): Promise<number> {
	const dir = arg(args, "dir", LANE_DIR);
	const list = arg(args, "lanes").split(",").filter(Boolean);
	const root = arg(
		args,
		"out",
		join(process.env.RUNNER_TEMP ?? "/tmp", "hobo-lanes"),
	);
	mkdirSync(root, { recursive: true });
	rmSync(slowTestsFile(root), { force: true });
	const lanes = new Map(loadLanes(dir).map((lane) => [lane.id, lane]));
	const laneFor = (run: string) => lanes.get(run.split(":")[0] ?? "");
	for (const run of list)
		if (!laneFor(run)) throw new Error(`unknown lane ${run}`);
	const jobs = Number(arg(args, "jobs", String(availableParallelism())));
	if (!Number.isSafeInteger(jobs) || jobs < 1)
		throw new Error("invalid lane worker count");
	const parallelWorkspace = args.includes("--parallel-workspace");
	if (parallelWorkspace) {
		const testWorkerCap = Number(process.env.HOBO_TEST_MAX_WORKERS);
		const workspaceWorkers = Math.min(
			availableParallelism(),
			Math.max(1, Math.floor(testWorkerCap || availableParallelism())),
		);
		const forecast = estimateFabricExecution({
			list,
			lanes,
			workers: jobs,
			workspaceWorkers,
		});
		const label = `Fabric execution estimate ${forecast.seconds}s (serial chain ${forecast.serial}s, independent pool ${forecast.independent}s, before job setup and reporting)`;
		if (forecast.seconds >= 60) process.stderr.write(`::warning::${label}\n`);
		summary(label);
	}
	const results = await runLanes(
		list,
		dir,
		root,
		jobs,
		(run) => laneFor(run)?.turbo === true,
		parallelWorkspace,
		{
			estimate: (run) => laneFor(run)?.seconds ?? 0,
			stopOnFailure: args.includes("--stop-on-failure"),
			assignment: args.includes("--distributed")
				? {
						suites: completedSuites(
							`${arg(args, "assigned", "").split(",").join("\n")}\n`,
						),
						rivet: args.includes("--rivet-owner"),
					}
				: undefined,
		},
	);
	writeFileSync(
		join(root, `results-${arg(args, "bucket", "local")}.json`),
		JSON.stringify(results),
	);
	summary(
		[
			`### Lanes (${arg(args, "bucket", "local")})`,
			"",
			"| lane | result | s |",
			"|---|---|---|",
			...results.map((r) => `| ${r.id} | ${r.status} | ${r.seconds} |`),
		].join("\n"),
	);
	summarizeSlowTests(root);
	return results.some((r) => r.status === "failed") ? 1 : 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
	const [command, ...rest] = process.argv.slice(2);
	const run =
		command === "plan"
			? Promise.resolve(planCommand(rest))
			: command === "run"
				? runCommand(rest)
				: Promise.reject(new Error("usage: ci-lanes.mts plan|run [--flags]"));
	run.then(
		(code) => {
			process.exitCode = code;
		},
		(error: Error) => {
			process.stderr.write(`${error.message}\n`);
			process.exitCode = 2;
		},
	);
}
