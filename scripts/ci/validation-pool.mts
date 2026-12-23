import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	checkInputText,
	inputOrDefault,
	readEnvironment,
	uniqueEntries,
} from "../lib/input-schemas.mts";

import { isArray, isString, type Json } from "../lib/pins-json.ts";
import {
	estimateFabricExecution,
	type LaneResult,
	loadLanes,
	NOT_NEEDED,
} from "./ci-lanes.mts";
import { checkpointBinding } from "./lane-checkpoints.mts";

const observedSeconds = new Map([
	["workspace-tests", 115],
	["pricing-gate:0/2", 145],
	["pricing-gate:1/2", 90],
	["aws-emulator", 75],
	["cloudflare-container", 5],
	["cloudflare-workerd", 10],
	["pr-gate-validation", 30],
	["pr-affected", 15],
	["data-live", 60],
	["pr-offpath", 8],
	["release-integration:0/1", 12],
]);

const measuredLaneSeconds = new Map([
	["data-live", 145],
	["pr-affected", 28],
	["pr-gate-validation", 21],
	["release-integration:0/1", 21],
	["pr-offpath", 9],
	["actions-lock", 3],
	["secret-scan", 1],
	["release-contract", 1],
	["artifact-trust", 1],
]);

export function packByMeasuredTime(lanes: readonly string[]): string[][] {
	const first = { ids: [] as string[], seconds: 0 };
	const second = { ids: [] as string[], seconds: 0 };
	const ordered = [...lanes].sort(
		(a, b) =>
			(measuredLaneSeconds.get(b) ?? 0) - (measuredLaneSeconds.get(a) ?? 0) ||
			a.localeCompare(b),
	);
	for (const id of ordered) {
		const bin = first.seconds <= second.seconds ? first : second;
		bin.ids.push(id);
		bin.seconds += measuredLaneSeconds.get(id) ?? 0;
	}
	return [first.ids, second.ids].filter((ids) => ids.length);
}

export function distributionCost(
	planned: readonly string[],
	groups: readonly string[][],
	workerEvidence = false,
	queueSeconds = 0,
) {
	const lanes = new Map(loadLanes().map((lane) => [lane.id, lane]));
	const execute = (list: readonly string[]) =>
		estimateFabricExecution({
			list,
			lanes,
			workers: 4,
			workspaceWorkers: 2,
			seconds: (id) =>
				observedSeconds.get(id) ?? observedSeconds.get(id.split(":")[0] ?? ""),
		}).seconds;
	const local = 75 + execute(planned);
	const distributed =
		(workerEvidence ? 122 : 156) +
		queueSeconds +
		Math.max(...groups.map(execute));
	return { local, distributed };
}

export function partQueueSeconds(plannerQueueSeconds: number): number {
	return Math.min(900, 120 + 4 * Math.max(0, plannerQueueSeconds));
}

export function keepsSplit(
	planned: readonly string[],
	groups: readonly string[][],
	workerEvidence: boolean,
	plannerQueueSeconds: number | undefined,
): boolean {
	if (plannerQueueSeconds === undefined) return true;
	const { local, distributed } = distributionCost(
		planned,
		groups,
		workerEvidence,
		partQueueSeconds(plannerQueueSeconds),
	);
	return distributed + 20 <= local;
}

const HOSTED_RUNNERS = 20;
const MERGE_GROUP_RUNNERS = 5;

export function yieldsToMergeGroups(
	event: string,
	activeMergeGroups: number | undefined,
	demand?: Readonly<{ activeJobs: number | undefined; groups: number }>,
): boolean {
	if (event !== "pull_request" || activeMergeGroups === 0) return false;
	return (
		activeMergeGroups === undefined ||
		demand?.activeJobs === undefined ||
		demand.activeJobs + demand.groups > HOSTED_RUNNERS - MERGE_GROUP_RUNNERS
	);
}

export function validationGroups(planned: readonly string[]): string[][] {
	const workspace = planned.filter((id) => id.startsWith("workspace-tests:"));
	const broad = [4, 6, 8].includes(workspace.length);
	const pricingPair = ["pricing-gate:0/2", "pricing-gate:1/2"].every((id) =>
		planned.includes(id),
	);
	const focusedAws =
		!broad &&
		!pricingPair &&
		workspace.length === 1 &&
		planned.includes("aws-emulator");
	if (!broad && !pricingPair && !focusedAws) return [];
	const groups: string[][] = [];
	if (broad) {
		const count = workspace.length;
		for (let i = 0; i < count / 2; i++)
			groups.push([
				`workspace-tests:${i}/${count}`,
				`workspace-tests:${count - 1 - i}/${count}`,
			]);
	} else if (workspace.length) {
		groups.push(
			Array.from(
				{ length: workspace.length },
				(_, i) => `workspace-tests:${i}/${workspace.length}`,
			),
		);
	}
	const remaining = new Set(planned.filter((id) => !workspace.includes(id)));
	const emulators = [
		"aws-emulator",
		"cloudflare-workerd",
		"cloudflare-container",
	];
	const sharePricing =
		broad && pricingPair && emulators.some((lane) => remaining.has(lane));
	const splitEmulators =
		sharePricing &&
		workspace.length <= 6 &&
		(remaining.has("pr-affected") || remaining.has("aws-emulator"));
	const affected = broad ? ["pr-affected"] : [];
	if (splitEmulators) affected.push(...emulators);
	else if (sharePricing && remaining.has("aws-emulator"))
		affected.push("aws-emulator");
	const pricing = splitEmulators ? [] : [...emulators];
	if (sharePricing) pricing.push("pricing-gate:0/2");
	if (
		sharePricing &&
		workspace.length === 8 &&
		remaining.has("data-live") &&
		remaining.has("pr-gate-validation")
	) {
		pricing.push("pr-offpath", "release-integration:0/1");
	}
	for (const ids of [
		["pricing-gate:1/2"],
		sharePricing ? [] : ["pricing-gate:0/2"],
		affected,
		pricing,
	]) {
		const selected = ids.filter((id) => remaining.delete(id));
		if (selected.length) groups.push(selected);
	}
	const single = groups[0];
	if (focusedAws && single && remaining.has("data-live")) {
		for (const id of ["pr-affected", "pr-offpath", "release-integration:0/1"])
			if (remaining.delete(id)) single.push(id);
	}
	if (
		!focusedAws &&
		single?.length === 1 &&
		single[0] === "workspace-tests:0/1" &&
		!remaining.has("data-live")
	) {
		single.push(...remaining);
	} else if (remaining.size) groups.push([...remaining]);
	if (
		new Set(planned).size !== planned.length ||
		groups.flat().sort().join(",") !== [...planned].sort().join(",")
	)
		throw new Error("Invalid lane partition");
	if (focusedAws || workspace.length === 0 || workspace.length === 6) {
		const { local, distributed } = distributionCost(planned, groups);
		if (distributed + 20 > local) return [];
	}
	const [affectedGroup, residual] = groups.slice(-2);
	if (
		broad &&
		!planned.some((id) => id.startsWith("pricing-gate:")) &&
		affectedGroup?.join() === "pr-affected" &&
		residual?.includes("data-live") &&
		residual.every((id) => measuredLaneSeconds.has(id))
	) {
		const packed = packByMeasuredTime([...affectedGroup, ...residual]).sort(
			(a, b) =>
				Number(b.includes("pr-affected")) - Number(a.includes("pr-affected")),
		);
		groups.splice(-2, 2, ...packed);
	}
	return groups;
}

function laneId(run: string): string {
	return run.split(":")[0] ?? run;
}

let dockerLanes: ReadonlySet<string> | undefined;

export function dockerRuns(planned: readonly string[]): string[] {
	dockerLanes ??= new Set(
		loadLanes(fileURLToPath(new URL("./lanes", import.meta.url)))
			.filter((lane) => lane.needs.docker)
			.map((lane) => lane.id),
	);
	const docker = dockerLanes;
	return planned.filter((run) => docker.has(laneId(run)));
}

export function withoutDocker(planned: readonly string[]): string[] {
	const docker = new Set(dockerRuns(planned));
	return planned.filter((run) => !docker.has(run));
}

function sameRuns(a: readonly string[], b: readonly string[]): boolean {
	return JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
}

export function scopeLanes(
	planned: readonly string[],
	env: NodeJS.ProcessEnv,
): string[] {
	switch (env.HOBO_CI_DOCKER) {
		case "only": {
			const docker = dockerRuns(planned);
			const expected: unknown = JSON.parse(plannedDockerLanes(env));
			if (
				!docker.length ||
				!Array.isArray(expected) ||
				!sameRuns(docker, expected.map(String))
			)
				throw new Error("Validation plan changed between runners");
			return docker;
		}
		case "exclude":
			return withoutDocker(planned);
		default:
			return [...planned];
	}
}

export function independentPricingGroups(groups: readonly string[][]): boolean {
	const lanes = groups.flat();
	return (
		groups.length === 3 &&
		new Set(lanes).size === lanes.length &&
		["pricing-gate:0/2", "pricing-gate:1/2"].every((id) =>
			groups.some((group) => group.length === 1 && group[0] === id),
		) &&
		groups.some(
			(group) =>
				group.includes("pr-gate-validation") &&
				group.every((id) =>
					[
						"actions-lock",
						"secret-scan",
						"pr-gate-validation",
						"pr-affected",
						"data-live",
						"pr-offpath",
					].includes(id),
				),
		)
	);
}

export function validationPart(
	planned: readonly string[],
	env: NodeJS.ProcessEnv,
) {
	const index = env.HOBO_CI_PART;
	if (!index && !env.HOBO_CI_GROUPS) return undefined;
	if (!index || !/^(?:0|[1-9]\d*)$/u.test(index))
		throw new Error("Missing validation group");
	const groups = validationGroups(planned);
	const group = groups[Number(index)];
	if (
		!group ||
		JSON.stringify(groups) !== env.HOBO_CI_GROUPS ||
		(env.HOBO_CI_WORKER_EVIDENCE === "true" &&
			(!independentPricingGroups(groups) ||
				JSON.stringify([...groups.keys()]) !== env.HOBO_CI_INDEXES))
	)
		throw new Error("Validation plan changed between runners");
	return group;
}

export function validateReceipt(
	expected: readonly string[],
	results: readonly { id: string; status: string }[],
) {
	if (
		results.length !== expected.length ||
		new Set(results.map((r) => r.id)).size !== expected.length ||
		results.some(
			(r) =>
				!expected.includes(r.id) ||
				(r.status !== "passed" &&
					(r.status !== "not-needed" ||
						r.id.startsWith("workspace-tests:") ||
						r.id === "pricing-gate:1/2")),
		)
	)
		throw new Error("Incomplete validation group");
	return results;
}

export function verifyAssignments(claims: string[], passed: string[]) {
	const complete = new Set(passed);
	if (claims.some((s) => !complete.has(s)))
		throw new Error("Missing completed workspace suite");
}

export function passedWorkspaceSuites(
	group: readonly string[],
	results: readonly { id: string; status: string }[],
	passed: readonly string[],
): string[] {
	const workspace = group.filter((id) => id.startsWith("workspace-tests:"));
	if (!workspace.length) return [];
	const resultsById = uniqueEntries(
		results,
		(result) => result.id,
		(first, second) => first.status === second.status,
	);
	return workspace.every((id) => resultsById.get(id)?.status === "passed")
		? [...passed]
		: [];
}

function suites(input: Json | undefined) {
	if (!isArray(input)) throw new Error("Missing workspace suite list");
	return input.map((name) => {
		if (!isString(name) || !/^@hobo\/[a-z0-9-]+$/u.test(name))
			throw new Error("Invalid workspace suite name");
		return name;
	});
}

export function validateWorker(
	group: readonly string[],
	results: readonly Pick<LaneResult, "id" | "status" | "code">[],
	completed: Json | undefined,
	assigned: Json | undefined,
) {
	const verified = validateReceipt(group, results);
	if (
		results.some(
			(result) => result.code !== (result.status === "passed" ? 0 : NOT_NEEDED),
		)
	)
		throw new Error("Inconsistent validation exit code");
	const passed = suites(completed);
	return {
		results: verified,
		claimed: suites(assigned),
		passed: passedWorkspaceSuites(group, verified, passed),
	};
}

export function receiptBinding() {
	const { CI_BASE: base, GITHUB_SHA: head } = process.env;
	if (!base || !head) throw new Error("Missing validation revision");
	return checkpointBinding(
		base,
		head,
		process.env.HOBO_CI_TREE ?? "",
		process.env,
	);
}

function plannedDockerLanes(env: NodeJS.ProcessEnv): string {
	return inputOrDefault(
		"HOBO_CI_DOCKER_LANES",
		readEnvironment(env, "HOBO_CI_DOCKER_LANES", checkInputText),
		"[]",
	);
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	const groups: string[][] = JSON.parse(process.env.HOBO_CI_GROUPS ?? "[]");
	const docker: string[] = JSON.parse(plannedDockerLanes(process.env));
	const dir = process.argv[2];
	if (!dir || !groups.length) throw new Error("Missing validation groups");
	const parts: [string, readonly string[]][] = [
		...groups.map((group, index): [string, string[]] => [String(index), group]),
		...(docker.length ? [["docker", docker] as [string, string[]]] : []),
	];
	const binding = receiptBinding();
	let compatible = Boolean(binding);
	const claimed: string[] = [];
	const passed: string[] = [];
	const results = parts.flatMap(([index, group]) => {
		const receipt = JSON.parse(
			readFileSync(join(dir, `part-${index}.json`), "utf8"),
		);
		if (receipt.sha !== process.env.GITHUB_SHA)
			throw new Error("Wrong validation revision");
		const worker = validateWorker(
			group,
			receipt.results,
			receipt.passed,
			receipt.claimed,
		);
		claimed.push(...worker.claimed);
		passed.push(...worker.passed);
		if (receipt.binding !== binding) compatible = false;
		return worker.results;
	});
	verifyAssignments(claimed, passed);
	writeFileSync(
		join(dir, "results-local.json"),
		JSON.stringify(compatible ? results : []),
	);
	console.log(parts.flatMap(([, group]) => group).join(","));
}
