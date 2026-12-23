import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { duplicateFixRefusals, parseRedIssues } from "../ci/main-red.mts";
import { passingFabricRun } from "../ci/pr-fabric-reuse.mts";
import { type History, localHistory, staleBase } from "../ci/stale-base.mts";

export type Pull = Readonly<{
	number: number;
	title: string;
	branch: string;
	base: string;
	head: string;
	draft: boolean;
}>;

export type Stack = Readonly<{ bottom: Pull; layers: readonly Pull[] }>;

export type Plan = Readonly<{
	bottom: Pull;
	ready: readonly Pull[];
	held: readonly Pull[];
}>;

export type MergeMethod = "merge" | "squash";

export type Gh = Readonly<{
	pulls(): Pull[];
	mergeMethod(): MergeMethod;
	allowsMergeCommits?(): boolean;
	mergeLayer?(layer: Pull, parent: Pull): LandResult;
	baseDrift(planned: Plan): string[];
	passingRun(layer: Pull): boolean;
	branchTip(branch: string): string;
	landStack(top: Pull, method?: MergeMethod): LandResult;
	settle(top: Pull, request: string): LandResult;
	duplicateFix?(planned: Plan): string[];
}>;

export type LandResult = Readonly<{
	status: "pending" | "merged" | "enqueued" | "failed";
	message: string;
	request?: string | undefined;
	pushedHead?: string | undefined;
	sameTree?: boolean | undefined;
}>;

export function stacks(pulls: readonly Pull[], trunk = "main"): Stack[] {
	const children = new Map<string, Pull[]>();
	for (const pull of pulls)
		children.set(pull.base, [...(children.get(pull.base) ?? []), pull]);
	return pulls
		.filter((pull) => pull.base === trunk)
		.sort((a, b) => a.number - b.number)
		.map((bottom) => {
			const layers: Pull[] = [];
			const seen = new Set([bottom.branch]);
			let top = bottom;
			for (;;) {
				const next = children.get(top.branch) ?? [];
				const only = next[0];
				if (next.length !== 1 || !only || seen.has(only.branch)) break;
				seen.add(only.branch);
				layers.push(only);
				top = only;
			}
			return { bottom, layers };
		});
}

export type Unplanned = Readonly<{ pull: Pull; reason: string }>;

export function unplanned(pulls: readonly Pull[], trunk = "main"): Unplanned[] {
	const planned = new Set(
		stacks(pulls, trunk).flatMap((stack) =>
			[stack.bottom, ...stack.layers].map((pull) => pull.number),
		),
	);
	const byBranch = new Map<string, Pull[]>();
	for (const pull of pulls)
		byBranch.set(pull.branch, [...(byBranch.get(pull.branch) ?? []), pull]);
	const sharing = (base: string) =>
		pulls.filter((pull) => pull.base === base).length;
	const why = (pull: Pull): string => {
		const seen = new Set<string>();
		for (let at = pull; ; ) {
			const below = at === pull ? "its" : `#${at.number}'s`;
			if (at.base === trunk) return `not planned under ${trunk}`;
			const parents = byBranch.get(at.base) ?? [];
			const [parent] = parents;
			if (!parent)
				return `orphaned: ${below} base ${at.base} is neither ${trunk} nor an open pull request's branch; if that branch's pull request merged, delete the branch so GitHub retargets the layer above it`;
			if (parents.length > 1)
				return `held: ${parents.length} open pull requests have branch ${at.base} (${parents.map((open) => `#${open.number}`).join(", ")}), so the layer below ${below === "its" ? "it" : `#${at.number}`} is ambiguous`;
			if (sharing(at.base) > 1)
				return `held: ${sharing(at.base)} open pull requests share base ${at.base}, so the stack forks there`;
			if (seen.has(at.branch))
				return `held: the bases above #${at.number} form a cycle`;
			seen.add(at.branch);
			at = parent;
		}
	};
	return pulls
		.filter((pull) => !planned.has(pull.number))
		.sort((a, b) => a.number - b.number)
		.map((pull) => ({ pull, reason: why(pull) }));
}

export function plan(stack: Stack, maxLayers = Number.POSITIVE_INFINITY): Plan {
	if (stack.bottom.draft)
		return { bottom: stack.bottom, ready: [], held: stack.layers };
	const draft = stack.layers.findIndex((layer) => layer.draft);
	const end = Math.min(
		draft === -1 ? stack.layers.length : draft,
		Math.max(0, Math.floor(maxLayers)),
	);
	return {
		bottom: stack.bottom,
		ready: stack.layers.slice(0, end),
		held: stack.layers.slice(end),
	};
}

export function layersBelow(planned: Plan, pull: number): Plan {
	const at = planned.ready.findIndex((layer) => layer.number === pull);
	if (at === -1) return planned;
	return {
		bottom: planned.bottom,
		ready: planned.ready.slice(0, at),
		held: [...planned.ready.slice(at), ...planned.held],
	};
}

const notDescendant = /PR #(\d+)'s branch is not a linear descendant/u;
const queueRefusesMethod = /Custom merge params are not supported/u;

export function top(planned: Plan): Pull {
	return planned.ready.at(-1) ?? planned.bottom;
}

export function staleLayers(gh: Gh, planned: Plan): string[] {
	return [planned.bottom, ...planned.ready].flatMap((layer) => {
		const tip = gh.branchTip(layer.branch);
		return tip === layer.head
			? []
			: [
					`#${layer.number} is at ${tip.slice(0, 10)} on ${layer.branch}, but GitHub reports ${layer.head.slice(0, 10)}`,
				];
	});
}

export function describe(plans: readonly Plan[]): string {
	return plans
		.map((planned) =>
			[
				planned.bottom.draft
					? `#${planned.bottom.number} is a draft; its stack waits`
					: `#${planned.bottom.number}..#${top(planned).number} land as one unit (${planned.ready.length + 1} pull request(s))`,
				planned.held.length
					? `  #${planned.held[0]?.number} and ${planned.held.length - 1} above it wait`
					: "",
			]
				.filter(Boolean)
				.join("\n"),
		)
		.join("\n");
}

export type Landing = Readonly<{ report: string[]; refused: boolean }>;

type LandOptions = Readonly<{
	apply: boolean;
	only?: number | undefined;
	maxLayers?: number | undefined;
}>;

export function land(gh: Gh, options: LandOptions): string[] {
	return landStacks(gh, options).report;
}

export function landStacks(gh: Gh, options: LandOptions): Landing {
	const open = gh.pulls();
	const stranded = unplanned(open).filter(
		(entry) => options.only === undefined || entry.pull.number === options.only,
	);
	let refused = options.only !== undefined && stranded.length > 0;
	const plans = stacks(open)
		.filter(
			(stack) =>
				options.only === undefined ||
				[stack.bottom, ...stack.layers].some(
					(pull) => pull.number === options.only,
				),
		)
		.map((stack) => plan(stack, options.maxLayers));
	const report = [
		describe(plans),
		...stranded.map((entry) => `#${entry.pull.number} ${entry.reason}`),
	].filter(Boolean);
	if (!options.apply || refused) return { report, refused };
	const method = gh.mergeMethod();
	const layerMerges =
		method === "squash" &&
		gh.mergeLayer !== undefined &&
		gh.allowsMergeCommits?.() === true;
	for (const planned of plans) {
		if (planned.bottom.draft) continue;
		const result = layerMerges
			? mergeLayersThenQueue(gh, planned, method, options.maxLayers)
			: landOne(gh, planned, method, options.maxLayers);
		report.push(...result.report);
		if (result.refused) refused = true;
	}
	return { report, refused };
}

function currentStack(gh: Gh, bottom: number): Stack | undefined {
	return stacks(gh.pulls()).find((stack) => stack.bottom.number === bottom);
}

function refusals(
	gh: Gh,
	planned: Plan,
	fold?: Readonly<{ testedTrees: ReadonlySet<string> }>,
): string[] {
	const last = top(planned);
	try {
		const duplicate = gh.duplicateFix?.(planned) ?? [];
		if (duplicate.length > 0) return duplicate;
		const stale = staleLayers(gh, planned);
		if (stale.length > 0)
			return [
				`#${last.number}: refused: GitHub has not caught up with the branch. Run again once it shows the push`,
				...stale.map((line) => `  ${line}`),
			];
		const drift = fold ? [] : gh.baseDrift(planned);
		if (drift.length > 0) return drift;
		return [planned.bottom, ...planned.ready].flatMap((layer) =>
			fold?.testedTrees.has(layer.head) || gh.passingRun(layer)
				? []
				: [
						`#${layer.number}: refused: no passing HoBo CI Fabric pull request run for ${layer.head.slice(0, 10)}. Let the required checks pass first.`,
					],
		);
	} catch (error) {
		return [
			`#${last.number}: refused: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`,
		];
	}
}

function mergeLayersThenQueue(
	gh: Gh,
	planned: Plan,
	method: MergeMethod,
	maxLayers: number | undefined,
): Landing {
	const report: string[] = [];
	const expected = [planned.bottom, ...planned.ready];
	const testedTrees = new Set<string>();
	for (let end = expected.length - 1; end >= 0; end--) {
		const stack = currentStack(gh, planned.bottom.number);
		const current = stack && plan(stack, maxLayers);
		const layers = current ? [current.bottom, ...current.ready] : [];
		for (const [i, wanted] of expected.entries()) {
			const live = layers[i];
			if (
				!live ||
				live.draft ||
				live.number !== wanted.number ||
				live.branch !== wanted.branch ||
				live.base !== wanted.base ||
				live.head !== wanted.head
			) {
				report.push(
					`#${wanted.number}: refused: stack changed since planning. Check the current tips before retrying`,
				);
				return { report, refused: true };
			}
		}
		const layer = expected[end];
		if (!layer) throw new Error("Missing planned layer");
		const parent = expected[end - 1];
		if (!parent) {
			const queued = landOne(
				gh,
				{ bottom: layer, ready: [], held: [] },
				method,
				maxLayers,
			);
			return { report: [...report, ...queued.report], refused: queued.refused };
		}
		const rejected = refusals(
			gh,
			{ ...planned, ready: expected.slice(1) },
			{ testedTrees },
		);
		if (rejected.length > 0)
			return { report: [...report, ...rejected], refused: true };
		const result = gh.mergeLayer?.(layer, parent) ?? {
			status: "failed",
			message: "no layer merge",
		};
		report.push(`#${layer.number}: ${result.status} ${result.message}`.trim());
		if (result.status !== "merged" || !result.pushedHead)
			return { report, refused: true };
		if (result.sameTree) testedTrees.add(result.pushedHead);
		expected.pop();
		expected[end - 1] = { ...parent, head: result.pushedHead };
	}
	throw new Error("Missing stack bottom");
}

function landOne(
	gh: Gh,
	first: Plan,
	method: MergeMethod,
	maxLayers: number | undefined,
): Landing {
	const report: string[] = [];
	let planned: Plan | undefined = first;
	for (let segment = 0; planned && segment < 1000; segment++) {
		const last = top(planned);
		let result: LandResult;
		try {
			const segmentPlan: Plan = planned;
			const attempt = (chosen?: MergeMethod) => {
				const rejected = refusals(gh, segmentPlan);
				if (rejected.length > 0) {
					report.push(...rejected);
					return undefined;
				}
				const answer = gh.landStack(last, chosen);
				return answer.status === "pending" && answer.request
					? gh.settle(last, answer.request)
					: answer;
			};
			let answer = attempt(method);
			if (
				answer?.status === "failed" &&
				queueRefusesMethod.test(answer.message)
			)
				answer = attempt();
			if (!answer) return { report, refused: true };
			result = answer;
		} catch (error) {
			report.push(
				`#${last.number}: refused: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`,
			);
			return { report, refused: true };
		}
		report.push(`#${last.number}: ${result.status} ${result.message}`.trim());
		const broken = notDescendant.exec(result.message)?.[1];
		if (result.status === "failed" && broken) {
			const shorter = layersBelow(planned, Number(broken));
			if (shorter.ready.length === planned.ready.length)
				return { report, refused: true };
			report.push(
				`  #${broken} is not a descendant of the layer below it; landing the layers under it first`,
			);
			planned = shorter;
			continue;
		}
		if (result.status !== "merged" || last === planned.bottom)
			return { report, refused: result.status === "failed" };
		const bottom: number = planned.bottom.number;
		const next: Stack | undefined = stacks(gh.pulls()).find(
			(stack) => stack.bottom.number === bottom,
		);
		planned = next ? plan(next, maxLayers) : undefined;
	}
	return { report, refused: planned !== undefined };
}

type Run = (command: string, ...args: string[]) => string;

function parseResult(text: string): LandResult {
	const answer = JSON.parse(text);
	const status = ["pending", "merged", "enqueued", "failed"].find(
		(candidate) => candidate === answer?.status,
	);
	if (
		status !== "pending" &&
		status !== "merged" &&
		status !== "enqueued" &&
		status !== "failed"
	)
		throw new Error(`Unexpected merge answer: ${text.slice(0, 200)}`);
	return {
		status,
		message: String(answer?.details?.message ?? ""),
		request:
			answer?.details?.uuid === undefined
				? undefined
				: String(answer.details.uuid),
	};
}

function parsePulls(text: string): Pull[] {
	const rows = JSON.parse(text);
	if (!Array.isArray(rows)) throw new Error("Expected a list of pull requests");
	return rows.map((row) => ({
		number: Number(row.number),
		title: String(row.title),
		branch: String(row.head?.ref),
		base: String(row.base?.ref),
		head: String(row.head?.sha),
		draft: row.draft === true,
	}));
}

export function allowedMethod(
	repositoryAllowsMerge: boolean,
	rulesJson: string,
): MergeMethod {
	const rules: unknown = JSON.parse(rulesJson);
	const allowed = (Array.isArray(rules) ? rules : [])
		.filter((rule) => rule?.type === "pull_request")
		.flatMap((rule) => rule?.parameters?.allowed_merge_methods ?? []);
	const rulesetAllowsMerge = allowed.length === 0 || allowed.includes("merge");
	return repositoryAllowsMerge && rulesetAllowsMerge ? "merge" : "squash";
}

export const runCommand: Run = (command, ...args) => {
	const result = spawnSync(command, args, {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		maxBuffer: 256 * 1024 * 1024,
	});
	if (result.error) throw result.error;
	if (result.status !== 0)
		throw new Error(
			result.stderr.trim() || `${command} exited with ${result.status}`,
		);
	return result.stdout;
};

export function github(
	run: Run,
	repo: string,
	history: History = localHistory(process.cwd()),
): Gh {
	const api = (...args: string[]) => run("gh", "api", ...args);
	const remote = `https://github.com/${repo}`;
	const tip = (branch: string) => {
		const ref = `refs/heads/${branch}`;
		const head = run("git", "ls-remote", remote, ref)
			.split("\n")
			.map((line) => line.split("\t"))
			.find(([, name]) => name === ref)?.[0];
		if (!head) throw new Error(`${ref} is not on ${remote}`);
		run(
			"git",
			"fetch",
			"--quiet",
			"--no-tags",
			"--no-write-fetch-head",
			remote,
			head,
		);
		return head;
	};
	return {
		pulls() {
			const all: Pull[] = [];
			for (let page = 1; ; page++) {
				const rows = parsePulls(
					api(`repos/${repo}/pulls?state=open&per_page=100&page=${page}`),
				);
				all.push(...rows);
				if (rows.length < 100) return all;
			}
		},
		allowsMergeCommits() {
			return (
				api(`repos/${repo}`, "--jq", ".allow_merge_commit").trim() === "true"
			);
		},
		branchTip: tip,
		duplicateFix(planned) {
			const issues = parseRedIssues(
				JSON.parse(
					api(`repos/${repo}/issues?labels=ci-health&state=open&per_page=100`),
				),
			);
			if (issues.every((issue) => issue.files.length === 0)) return [];
			const files = (pull: number) =>
				api(
					`repos/${repo}/pulls/${pull}/files?per_page=100`,
					"--jq",
					".[].filename",
				)
					.split("\n")
					.filter(Boolean);
			const landing = [planned.bottom, ...planned.ready];
			const changed = landing.flatMap((pull) => files(pull.number));
			const red = new Set(issues.flatMap((issue) => issue.files));
			if (!changed.some((file) => red.has(file))) return [];
			const numbers = new Set(landing.map((pull) => pull.number));
			const others = this.pulls()
				.filter((pull) => !pull.draft && !numbers.has(pull.number))
				.map((pull) => ({ number: pull.number, files: files(pull.number) }));
			return duplicateFixRefusals(top(planned).number, changed, issues, others);
		},
		baseDrift(planned) {
			const base = tip("main");
			return [planned.bottom, ...planned.ready].flatMap((layer) => {
				const { refusals } = staleBase(history, base, layer.head);
				return refusals.length > 0
					? [
							`#${layer.number}: refused: refresh ${layer.branch} from main and let required checks pass again`,
							...refusals.map((line) => `  ${line}`),
						]
					: [];
			});
		},
		passingRun(layer) {
			if (!/^[0-9a-f]{40}$/u.test(layer.head)) return false;
			const path = `repos/${repo}/actions/workflows/hobo-ci.yml/runs?head_sha=${layer.head}&event=pull_request&per_page=100`;
			return passingFabricRun(api("--", path), repo, layer.number, layer.head);
		},
		mergeLayer(layer, parent) {
			try {
				if (tip(layer.branch) !== layer.head)
					return { status: "failed", message: "Head branch was modified" };
				const base = tip(layer.base);
				if (parent.branch !== layer.base || parent.head !== base)
					return { status: "failed", message: "Base branch was modified" };
				const tree = run("git", "merge-tree", "--write-tree", base, layer.head)
					.trim()
					.split("\n")[0];
				const sameTree =
					tree === run("git", "rev-parse", `${layer.head}^{tree}`).trim();
				const signer = `${run("git", "config", "user.name").trim()} <${run("git", "config", "user.email").trim()}>`;
				const merge = run(
					"git",
					"commit-tree",
					String(tree),
					"-p",
					base,
					"-p",
					layer.head,
					"-m",
					`Merge ${layer.branch} into ${layer.base} (#${layer.number})`,
					"-m",
					`Signed-off-by: ${signer}`,
				).trim();
				run(
					"git",
					"push",
					"--quiet",
					remote,
					`${merge}:refs/heads/${layer.base}`,
				);
				for (let poll = 0; poll < 30; poll++) {
					const merged = api(
						`repos/${repo}/pulls/${layer.number}`,
						"--jq",
						".merged",
					).trim();
					if (merged === "true")
						return {
							status: "merged",
							message: `pushed ${merge}`,
							pushedHead: merge,
							sameTree,
						};
					Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2_000);
				}
				return {
					status: "failed",
					message: `pushed ${merge}, but GitHub has not marked it merged`,
				};
			} catch (error) {
				return {
					status: "failed",
					message:
						error instanceof Error
							? (error.message.split("\n")[0] ?? "")
							: String(error),
				};
			}
		},
		mergeMethod() {
			return allowedMethod(
				api(`repos/${repo}`, "--jq", ".allow_merge_commit").trim() === "true",
				api(`repos/${repo}/rules/branches/main`),
			);
		},
		landStack(last, method) {
			return parseResult(
				api(
					"-X",
					"PUT",
					`repos/${repo}/pulls/${last.number}/merge-async`,
					"-f",
					`sha=${last.head}`,
					...(method ? ["-f", `merge_method=${method}`] : []),
				),
			);
		},
		settle(last, request) {
			for (let poll = 0; poll < 90; poll++) {
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20_000);
				const result = parseResult(
					api(`repos/${repo}/pulls/${last.number}/merge-async/${request}`),
				);
				if (result.status !== "pending") return result;
			}
			return {
				status: "pending",
				message: "still pending after 30 minutes",
				request,
			};
		},
	};
}

export function parseArgs(args: readonly string[]) {
	let apply = false;
	let only: number | undefined;
	let maxLayers: number | undefined;
	let repo = "Hobo-Labs/HoBo";
	for (const arg of args) {
		const [flag, value] = arg.split("=", 2);
		if (arg === "--") continue;
		if (arg === "--apply") apply = true;
		else if (flag === "--pr" && value?.match(/^[1-9]\d*$/u))
			only = Number(value);
		else if (flag === "--max" && value?.match(/^[1-9]\d*$/u))
			maxLayers = Number(value);
		else if (flag === "--repo" && value?.match(/^[\w.-]+\/[\w.-]+$/u))
			repo = value;
		else
			throw new Error(
				"Usage: node scripts/dev/land-stacks.mts [--pr=N] [--max=N] [--repo=owner/name] [--apply]",
			);
	}
	return { apply, only, maxLayers, repo };
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	const { repo, ...options } = parseArgs(process.argv.slice(2));
	const { report, refused } = landStacks(github(runCommand, repo), options);
	for (const line of report) console.log(line);
	if (refused) process.exitCode = 1;
}
