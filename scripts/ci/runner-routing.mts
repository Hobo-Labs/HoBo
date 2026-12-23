#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

export const REF_READ_TIMEOUT_MS = 3_000;
export const REF_READ_ATTEMPTS = 3;
export const REF_READ_RETRY_BASE_MS = 250;
const TRANSIENT_STATUSES: ReadonlySet<number> = new Set([
	429, 500, 502, 503, 504,
]);
export const RUNNER_ROUTING_PATH = ".hobo/ci.json";

/** GitHub's generic self-hosted labels: any self-hosted runner has them. */
export const GENERIC_RUNNER_LABELS: ReadonlySet<string> = new Set([
	"self-hosted",
	"linux",
	"x64",
	"arm64",
	"windows",
	"macos",
]);

const LABEL = /^[a-z0-9][a-z0-9_.-]{0,79}$/u;
const SHA = /^[0-9a-f]{40}$/u;

export function reportsRunnerDisconnect(annotationMessage: string): boolean {
	return annotationMessage.startsWith(
		"The self-hosted runner lost communication with the server.",
	);
}

/** What `JSON.parse` returns. */
export type JsonValue =
	| null
	| boolean
	| number
	| string
	| readonly JsonValue[]
	| JsonObject;
export interface JsonObject {
	readonly [key: string]: JsonValue;
}

const tagOf = Object.prototype.toString;

export function asObject(value: JsonValue | undefined): JsonObject | undefined {
	// SAFETY: the tag check proves a plain object, which JSON.parse only produces as a JsonObject.
	return tagOf.call(value) === "[object Object]"
		? (value as JsonObject)
		: undefined;
}
export function asText(value: JsonValue | undefined): string | undefined {
	// SAFETY: the tag check proves a string primitive.
	return tagOf.call(value) === "[object String]"
		? (value as string)
		: undefined;
}
export function asNumber(value: JsonValue | undefined): number | undefined {
	// SAFETY: the tag check proves a number primitive.
	return tagOf.call(value) === "[object Number]"
		? (value as number)
		: undefined;
}
function asBoolean(value: JsonValue | undefined): boolean | undefined {
	return value === true || value === false ? value : undefined;
}

/** A plain object with exactly these keys, or nothing. */
function exactly(
	value: JsonValue | undefined,
	keys: readonly string[],
): JsonObject | undefined {
	return withKeys(value, keys, []);
}

function withKeys(
	value: JsonValue | undefined,
	required: readonly string[],
	optional: readonly string[],
): JsonObject | undefined {
	const object = asObject(value);
	if (!object) return undefined;
	const own = Object.keys(object);
	return own.length <= required.length + optional.length &&
		required.every((key) => own.includes(key)) &&
		own.every((key) => required.includes(key) || optional.includes(key))
		? object
		: undefined;
}

function whole(
	value: JsonValue | undefined,
	min: number,
	max: number,
): number | undefined {
	const number = asNumber(value);
	return number !== undefined &&
		Number.isInteger(number) &&
		number >= min &&
		number <= max
		? number
		: undefined;
}

function oneOf<T extends string>(
	value: JsonValue | undefined,
	options: readonly T[],
): T | undefined {
	return options.find((option) => option === value);
}

function routingLabel(value: JsonValue | undefined): string | undefined {
	const label = asText(value);
	return label !== undefined &&
		LABEL.test(label) &&
		!GENERIC_RUNNER_LABELS.has(label)
		? label
		: undefined;
}

function listOf<T>(
	value: JsonValue | undefined,
	max: number,
	each: (entry: JsonValue) => T | undefined,
): T[] | undefined {
	if (!Array.isArray(value) || value.length > max) return undefined;
	const parsed: T[] = [];
	for (const entry of value) {
		const item = each(entry);
		if (item === undefined) return undefined;
		parsed.push(item);
	}
	return parsed;
}

export type RunnerRoutingPool = Readonly<{
	labels: readonly string[];
	runnerNamePrefix: string;
	maxRunners: number;
}>;

export const MERGE_GROUP_POOL_HEALTH = [
	"healthy",
	"degraded",
	"unproven",
] as const;
export type MergeGroupPoolHealth = (typeof MERGE_GROUP_POOL_HEALTH)[number];

export type RunnerRouting = Readonly<{
	pin: "auto" | "fleet" | "local" | "github";
	queue: Readonly<{ maxWaitSeconds: number; maxQueued: number }>;
	labels: Readonly<{
		fleet: string;
		trunk: string;
		local: string;
		github: string;
		/** The box's own label, for the one job that builds in its Docker context. */
		box: string;
	}>;
	localRunner: boolean;
	/** Whether pull requests' deps-image job asks for `labels.box` (else the fleet label). */
	boxRunner: boolean;
	mainWorkspaceParallelCap: number;
	mainGate: Readonly<{
		/** `false` makes a push to main run its full gate even when the merge queue passed its tree. */
		reuseMergeQueue: boolean;
	}>;
	mergeGroup: Readonly<{
		reusePrFabric: boolean;
		minPoolHealth: MergeGroupPoolHealth;
	}>;
	verdict: Readonly<{
		minFreeRunners: number;
		enterMs: number;
		exitMs: number;
		stallMs: number;
	}>;
	box: Readonly<{
		slots: number;
		trunkSlots: number;
		trunkLend: 0 | 1;
		prCapWithTrunk: number;
		mergeGroupLeases: number;
		capacityVolatilityMb: number;
		trunkHeadroomFleetDeferMs: number;
		jobAdmission: "pull" | "push";
	}>;
	externalPools: readonly RunnerRoutingPool[];
	selfUpdate: Readonly<{ enabled: boolean; intervalHours: number }>;
}>;

function parseLabels(
	value: JsonValue | undefined,
): RunnerRouting["labels"] | undefined {
	const fields = exactly(value, ["fleet", "trunk", "local", "github", "box"]);
	const fleet = routingLabel(fields?.fleet);
	const trunk = routingLabel(fields?.trunk);
	const local = routingLabel(fields?.local);
	const github = routingLabel(fields?.github);
	const box = routingLabel(fields?.box);
	return fleet && trunk && local && github && box
		? { fleet, trunk, local, github, box }
		: undefined;
}

function parseMainGate(
	value: JsonValue | undefined,
): RunnerRouting["mainGate"] | undefined {
	const reuseMergeQueue = asBoolean(
		exactly(value, ["reuseMergeQueue"])?.reuseMergeQueue,
	);
	return reuseMergeQueue !== undefined ? { reuseMergeQueue } : undefined;
}

function parseVerdict(
	value: JsonValue | undefined,
): RunnerRouting["verdict"] | undefined {
	const fields = exactly(value, [
		"minFreeRunners",
		"enterMs",
		"exitMs",
		"stallMs",
	]);
	const minFreeRunners = whole(fields?.minFreeRunners, 1, 9999);
	const enterMs = whole(fields?.enterMs, 10_000, 3_600_000);
	const exitMs = whole(fields?.exitMs, 10_000, 3_600_000);
	const stallMs = whole(fields?.stallMs, 60_000, 3_600_000);
	return minFreeRunners !== undefined &&
		enterMs !== undefined &&
		exitMs !== undefined &&
		stallMs !== undefined
		? { minFreeRunners, enterMs, exitMs, stallMs }
		: undefined;
}

function parseBox(
	value: JsonValue | undefined,
): RunnerRouting["box"] | undefined {
	const fields = exactly(value, [
		"slots",
		"trunkSlots",
		"trunkLend",
		"prCapWithTrunk",
		"mergeGroupLeases",
		"capacityVolatilityMb",
		"trunkHeadroomFleetDeferMs",
		"jobAdmission",
	]);
	const slots = whole(fields?.slots, 1, 8);
	const trunkSlots = whole(fields?.trunkSlots, 0, 7);
	const lend = whole(fields?.trunkLend, 0, 1);
	const trunkLend = lend === 0 || lend === 1 ? lend : undefined;
	const prCapWithTrunk = whole(fields?.prCapWithTrunk, 0, 8);
	const mergeGroupLeases = whole(fields?.mergeGroupLeases, 1, 8);
	const capacityVolatilityMb = whole(
		fields?.capacityVolatilityMb,
		0,
		1_048_576,
	);
	const trunkHeadroomFleetDeferMs = whole(
		fields?.trunkHeadroomFleetDeferMs,
		1000,
		3_600_000,
	);
	const jobAdmission = oneOf(fields?.jobAdmission, ["pull", "push"] as const);
	return slots !== undefined &&
		trunkSlots !== undefined &&
		trunkSlots < slots &&
		trunkLend !== undefined &&
		prCapWithTrunk !== undefined &&
		mergeGroupLeases !== undefined &&
		capacityVolatilityMb !== undefined &&
		trunkHeadroomFleetDeferMs !== undefined &&
		jobAdmission
		? {
				slots,
				trunkSlots,
				trunkLend,
				prCapWithTrunk,
				mergeGroupLeases,
				capacityVolatilityMb,
				trunkHeadroomFleetDeferMs,
				jobAdmission,
			}
		: undefined;
}

function parsePool(entry: JsonValue): RunnerRoutingPool | undefined {
	const pool = exactly(entry, ["labels", "runnerNamePrefix", "maxRunners"]);
	const labels = listOf(pool?.labels, 16, routingLabel);
	const prefix = asText(pool?.runnerNamePrefix);
	const maxRunners = whole(pool?.maxRunners, 0, 10_000);
	return labels &&
		labels.length > 0 &&
		prefix !== undefined &&
		prefix.length >= 1 &&
		prefix.length <= 128 &&
		maxRunners !== undefined
		? { labels, runnerNamePrefix: prefix, maxRunners }
		: undefined;
}

export function parseRunnerRouting(
	value: JsonValue | undefined,
): RunnerRouting | undefined {
	const top = exactly(value, [
		"pin",
		"queue",
		"labels",
		"localRunner",
		"boxRunner",
		"mainWorkspaceParallelCap",
		"mainGate",
		"mergeGroup",
		"selfUpdate",
		"verdict",
		"box",
		"externalPools",
	]);
	const pin = oneOf(top?.pin, ["auto", "fleet", "local", "github"] as const);
	const queueFields = exactly(top?.queue, ["maxWaitSeconds", "maxQueued"]);
	const maxWaitSeconds = whole(queueFields?.maxWaitSeconds, 1, 3600);
	const maxQueued = whole(queueFields?.maxQueued, 1, 1000);
	const labels = parseLabels(top?.labels);
	const localRunner = asBoolean(top?.localRunner);
	const boxRunner = asBoolean(top?.boxRunner);
	const mainWorkspaceParallelCap = whole(top?.mainWorkspaceParallelCap, 1, 8);
	const mainGate = parseMainGate(top?.mainGate);
	const mergeFields = exactly(top?.mergeGroup, [
		"reusePrFabric",
		"minPoolHealth",
	]);
	const reusePrFabric = asBoolean(mergeFields?.reusePrFabric);
	const minPoolHealth = oneOf(
		mergeFields?.minPoolHealth,
		MERGE_GROUP_POOL_HEALTH,
	);
	const updateFields = exactly(top?.selfUpdate, ["enabled", "intervalHours"]);
	const updateEnabled = asBoolean(updateFields?.enabled);
	const intervalHours = whole(updateFields?.intervalHours, 1, 168);
	const verdict = parseVerdict(top?.verdict);
	const box = parseBox(top?.box);
	const externalPools = listOf(top?.externalPools, 32, parsePool);
	return pin &&
		maxWaitSeconds !== undefined &&
		maxQueued !== undefined &&
		labels &&
		localRunner !== undefined &&
		boxRunner !== undefined &&
		mainWorkspaceParallelCap !== undefined &&
		mainGate &&
		reusePrFabric !== undefined &&
		minPoolHealth !== undefined &&
		updateEnabled !== undefined &&
		intervalHours !== undefined &&
		verdict &&
		box &&
		externalPools
		? {
				pin,
				queue: { maxWaitSeconds, maxQueued },
				labels,
				localRunner,
				boxRunner,
				mainWorkspaceParallelCap,
				mainGate,
				mergeGroup: { reusePrFabric, minPoolHealth },
				selfUpdate: { enabled: updateEnabled, intervalHours },
				verdict,
				box,
				externalPools,
			}
		: undefined;
}

export function parseJson(text: string): JsonValue | undefined {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/** `runnerRouting` from `.hobo/ci.json`'s text, or nothing. Never throws. */
export function readRunnerRouting(
	text: string | undefined,
): RunnerRouting | undefined {
	if (text === undefined) return undefined;
	return parseRunnerRouting(asObject(parseJson(text))?.runnerRouting);
}

export type RefMessageRead =
	| Readonly<{ kind: "found"; sha: string; text: string }>
	| Readonly<{ kind: "none"; why: string }>;

function retryDelayMs(response: Response, attempt: number): number {
	const header = response.headers.get("retry-after")?.trim() ?? "";
	const seconds = /^\d+$/u.test(header) ? Number(header) : undefined;
	return seconds === undefined
		? REF_READ_RETRY_BASE_MS * 2 ** (attempt - 1)
		: seconds * 1000;
}

/** The GitHub REST headers a token-bearing read or write sends. */
export function githubHeaders(token: string): Headers {
	const headers = new Headers({
		accept: "application/vnd.github+json",
		"x-github-api-version": "2022-11-28",
		"user-agent": "hobo-ci-routing",
	});
	if (token) headers.set("authorization", `Bearer ${token}`);
	return headers;
}

/** The commit a `GET /git/ref/...` answer points at, or nothing. */
function refCommit(body: JsonValue | undefined): string | undefined {
	const object = asObject(asObject(body)?.object);
	const sha = asText(object?.sha);
	return asText(object?.type) === "commit" && sha !== undefined && SHA.test(sha)
		? sha
		: undefined;
}

async function readJson(response: Response): Promise<JsonValue | undefined> {
	return parseJson(await response.text());
}

export async function readRefMessage(input: {
	apiUrl: string;
	repository: string;
	token: string;
	fetch?: typeof fetch | undefined;
	timeoutMs?: number;
	ref: string;
}): Promise<RefMessageRead> {
	const get = input.fetch ?? fetch;
	const timeoutMs = input.timeoutMs ?? REF_READ_TIMEOUT_MS;
	const deadlineMs = performance.now() + timeoutMs;
	const signal = AbortSignal.timeout(timeoutMs);
	const base = `${input.apiUrl.replace(/\/$/u, "")}/repos/${input.repository}/git`;
	const ref = input.ref.replace(/^refs\//u, "");
	const read = async (path: string): Promise<Response> => {
		for (let attempt = 1; ; attempt += 1) {
			let answer: Response | Error;
			try {
				answer = await get(`${base}${path}`, {
					headers: githubHeaders(input.token),
					signal,
				});
			} catch (error) {
				answer =
					error instanceof Error ? error : new Error("the request failed");
			}
			const transient =
				answer instanceof Response
					? TRANSIENT_STATUSES.has(answer.status)
					: !signal.aborted;
			const waitMs =
				answer instanceof Response
					? retryDelayMs(answer, attempt)
					: REF_READ_RETRY_BASE_MS * 2 ** (attempt - 1);
			if (
				!transient ||
				attempt >= REF_READ_ATTEMPTS ||
				performance.now() + waitMs >= deadlineMs
			) {
				if (answer instanceof Response) return answer;
				throw answer;
			}
			if (answer instanceof Response) await answer.body?.cancel();
			await delay(waitMs, undefined, { signal });
		}
	};
	const unreadable = (status: number): RefMessageRead => ({
		kind: "none",
		why: `the ref could not be read (HTTP ${status})`,
	});
	try {
		const refResponse = await read(`/ref/${ref}`);
		if (refResponse.status === 404) return { kind: "none", why: "no such ref" };
		if (refResponse.status !== 200) return unreadable(refResponse.status);
		const sha = refCommit(await readJson(refResponse));
		if (!sha) return { kind: "none", why: "the ref is not a commit" };
		const commitResponse = await read(`/commits/${sha}`);
		if (commitResponse.status !== 200) return unreadable(commitResponse.status);
		const message = asText(asObject(await readJson(commitResponse))?.message);
		return message === undefined
			? { kind: "none", why: "the commit has no message" }
			: { kind: "found", sha, text: message };
	} catch (error) {
		return {
			kind: "none",
			why:
				signal.aborted ||
				(error instanceof Error && error.name === "TimeoutError")
					? "the ref was not read in time"
					: "the ref could not be read",
		};
	}
}

/**
 * `[path] [--get <field>]`: the committed policy as JSON, or one top-level
 * field of it (`--get localRunner` prints `true` or `false`, which the fleet
 * probe's gate job reads). Exits 1 when the file has no valid policy or the
 * field is not one of its own.
 */
function main(argv: readonly string[]): number {
	const getAt = argv.indexOf("--get");
	const field = getAt === -1 ? undefined : argv[getAt + 1];
	const rest =
		getAt === -1
			? argv
			: argv.filter((_, index) => index < getAt || index > getAt + 1);
	const path = rest[0] ?? RUNNER_ROUTING_PATH;
	let text: string | undefined;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		text = undefined;
	}
	const policy = readRunnerRouting(text);
	if (!policy) {
		process.stderr.write(`${path} has no valid runnerRouting\n`);
		return 1;
	}
	if (getAt !== -1) {
		const entry = Object.entries(policy).find(([key]) => key === field);
		if (!entry) {
			process.stderr.write(`runnerRouting has no field ${field ?? "(none)"}\n`);
			return 1;
		}
		process.stdout.write(`${JSON.stringify(entry[1])}\n`);
		return 0;
	}
	process.stdout.write(`${JSON.stringify(policy)}\n`);
	return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href)
	process.exitCode = main(process.argv.slice(2));
