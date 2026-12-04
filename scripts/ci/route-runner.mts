#!/usr/bin/env node
/**
 * Route jobs using an explicit operator pin or the current relay slip for the
 * repository, event class and committed labels. An automatic route requires
 * this decision before the workflow receives any runner outputs.
 */
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	judgeRoutingSlip,
	type RoutingSlipClassName,
	type RoutingSlipRefusal,
	RUNNER_ROUTING_PATH,
	type RunnerRouting,
	readRoutingSlip,
	readRunnerRouting,
	routingLabels,
} from "./runner-routing.mts";

export const ROUTE_MODES = ["auto", "fleet", "local", "github"] as const;
export type RouteMode = (typeof ROUTE_MODES)[number];
export type RouteTier = Exclude<RouteMode, "auto">;
export type RouteDecision = Readonly<{
	tier: RouteTier;
	runner: string;
	reason: string;
	refusedBy: "none";
	slip:
		| Readonly<{ kind: "used"; reason: string; from: string }>
		| Readonly<{ kind: "unasked"; why: "pinned" }>;
}>;

export function parseRouteMode(value: string | undefined): RouteMode {
	if (!value) return "auto";
	const mode = ROUTE_MODES.find((candidate) => candidate === value.trim());
	if (!mode) throw new Error("unknown runner route");
	return mode;
}

/** A parsed JSON document: what GitHub answers with. */
export type JsonValue =
	| null
	| boolean
	| number
	| string
	| readonly JsonValue[]
	| JsonObject;
interface JsonObject {
	readonly [key: string]: JsonValue;
}

const tagOf = Object.prototype.toString;

function asObject(value: JsonValue | undefined): JsonObject | undefined {
	// SAFETY: the tag check proves a plain object, which JSON.parse only produces as a JsonObject.
	return tagOf.call(value) === "[object Object]"
		? (value as JsonObject)
		: undefined;
}
function asText(value: JsonValue | undefined): string | undefined {
	// SAFETY: the tag check proves a string primitive.
	return tagOf.call(value) === "[object String]"
		? (value as string)
		: undefined;
}
export const TRUNK_EVENTS: ReadonlySet<string> = new Set([
	"push",
	"workflow_dispatch",
	"merge_group",
	"workflow_run",
]);

/** The label this run asks the fleet for: the trunk label for trunk events. */
export function fleetLabelFor(
	event: string,
	labels: RunnerRouting["labels"],
): string {
	return TRUNK_EVENTS.has(event) ? labels.trunk : labels.fleet;
}

/** The only per-run routing input is an explicit operator pin. */
export function parseRouteArgs(argv: readonly string[]): RouteMode {
	if (argv.length === 0) return "auto";
	if (argv.length === 2 && argv[0] === "--route" && argv[1])
		return parseRouteMode(argv[1]);
	if (
		argv.length === 1 &&
		argv[0]?.startsWith("--route=") &&
		argv[0].length > 8
	)
		return parseRouteMode(argv[0].slice(8));
	throw new Error("expected --route <auto|fleet|local|github>");
}

/**
 * The slip class of this run: `trunk` for trunk events, `fork` for a pull
 * request whose head is another repository (never the trunk label), else `pr`.
 */
export function routeClass(
	event: string,
	payload: JsonValue | undefined,
): RoutingSlipClassName {
	if (TRUNK_EVENTS.has(event)) return "trunk";
	const pullRequest = asObject(asObject(payload)?.pull_request);
	if (!pullRequest)
		return event === "pull_request" || event === "pull_request_target"
			? "fork"
			: "pr";
	const repo = (side: string) =>
		asText(
			asObject(asObject(asObject(pullRequest[side])?.repo))?.full_name,
		)?.toLowerCase();
	const base = repo("base");
	return base !== undefined && repo("head") === base ? "pr" : "fork";
}

/** The refusal reason for a slip the reader refused. */
export const SLIP_REFUSAL_WHY = {
	malformed: "slip malformed",
	"wrong-repository": "slip names another repository",
	"label-not-allowed": "slip names a label not in runnerRouting.labels",
	expired: "slip expired",
} as const satisfies Readonly<Record<RoutingSlipRefusal, string>>;
/** The refusal reason when the relay has written no slip. */
export const NO_ROUTING_SLIP = "no routing slip";
/** Reasons indicating that the relay has no current slip. */
export const ABSENT_SLIP_WHYS: readonly string[] = [
	NO_ROUTING_SLIP,
	SLIP_REFUSAL_WHY.expired,
];

export type SlipReading =
	| Readonly<{ ok: true; decision: RouteDecision }>
	| Readonly<{ ok: false; why: string; usableSlip?: true }>;

/**
 * Reads the slip once and judges it: the decision it makes, or why there is
 * none. Never throws, and takes at most the reader's three seconds.
 */
export async function askSlip(input: {
	apiUrl: string;
	repository: string;
	token: string;
	labels: RunnerRouting["labels"];
	routeClass: RoutingSlipClassName;
	nowMs: () => number;
	fetch?: typeof fetch | undefined;
}): Promise<SlipReading> {
	const read = await readRoutingSlip({
		apiUrl: input.apiUrl,
		repository: input.repository,
		token: input.token,
		fetch: input.fetch,
	});
	if (read.kind === "none") return { ok: false, why: read.why };
	const judged = judgeRoutingSlip(read.text, {
		repository: input.repository,
		nowMs: input.nowMs(),
		labels: routingLabels({ labels: input.labels }),
	});
	if (!judged.ok) return { ok: false, why: SLIP_REFUSAL_WHY[judged.why] };
	const { slip } = judged;
	const route = slip.classes[input.routeClass];
	if (route.tier === "refused")
		return { ok: false, why: route.reason, usableSlip: true };
	// A pin is read from this checkout before asking the relay. Automatic
	// placement submits work only to the class's fleet label for priced admission.
	const label =
		input.routeClass === "trunk" ? input.labels.trunk : input.labels.fleet;
	if (
		route.tier !== "fleet" ||
		route.reason === "pinned" ||
		route.runner !== label ||
		label === input.labels.github ||
		label === input.labels.local
	)
		return {
			ok: false,
			why: "slip conflicts with committed automatic routing",
		};
	const from = `${slip.relay.nodeId}@${slip.relay.commit}`;
	return {
		ok: true,
		decision: {
			tier: route.tier,
			runner: route.runner,
			reason: `relay: slip from ${from}, ${route.reason}`,
			refusedBy: "none",
			slip: { kind: "used", reason: route.reason, from },
		},
	};
}

/** A file from the checkout, or nothing when it is not there. */
function readCheckoutFile(
	env: NodeJS.ProcessEnv,
	path: string,
): string | undefined {
	try {
		return readFileSync(
			join(env.GITHUB_WORKSPACE ?? process.cwd(), path),
			"utf8",
		);
	} catch {
		return undefined;
	}
}

/** The event that started the run, from the file GitHub names, or nothing. */
function readEventPayload(env: NodeJS.ProcessEnv): JsonValue | undefined {
	if (!env.GITHUB_EVENT_PATH) return undefined;
	try {
		// SAFETY: a JSON document is a JsonValue by construction.
		return JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")) as JsonValue;
	} catch {
		return undefined;
	}
}

export async function main(
	argv: readonly string[],
	env: NodeJS.ProcessEnv = process.env,
	io: Readonly<{
		/** The contents of `.hobo/ci.json`; read from the checkout when left out. */
		routingConfig?: string | undefined;
		/** The event payload; read from `GITHUB_EVENT_PATH` when left out. */
		eventPayload?: JsonValue | undefined;
		/** Used for the slip read only. */
		fetch?: typeof fetch;
		now?: () => number;
	}> = {},
): Promise<RouteDecision> {
	const requested = parseRouteArgs(argv);
	const settings = readRunnerRouting(
		"routingConfig" in io
			? io.routingConfig
			: readCheckoutFile(env, RUNNER_ROUTING_PATH),
	);
	if (!settings)
		throw new Error(
			`a valid runnerRouting policy is required in ${RUNNER_ROUTING_PATH}`,
		);
	const { labels } = settings;
	const mode = requested === "auto" ? settings.pin : requested;
	const event = env.GITHUB_EVENT_NAME ?? "";
	const boxLabel = settings.boxRunner ? labels.box : "";
	const runClass = routeClass(
		event,
		"eventPayload" in io ? io.eventPayload : readEventPayload(env),
	);
	if (mode === "local" && runClass === "fork")
		throw new Error("a local runner pin cannot admit a fork pull request");
	if (mode !== "auto") {
		return report(
			{
				tier: mode,
				runner: mode === "fleet" ? fleetLabelFor(event, labels) : labels[mode],
				reason: `routing is pinned to ${mode}`,
				refusedBy: "none",
				slip: { kind: "unasked", why: "pinned" },
			},
			env,
			boxLabel,
		);
	}
	const apiUrl = env.GITHUB_API_URL ?? "https://api.github.com";
	const repository = env.GITHUB_REPOSITORY ?? "";
	const token = env.GITHUB_TOKEN ?? "";
	const slip = await askSlip({
		apiUrl,
		repository,
		token,
		labels,
		routeClass: runClass,
		nowMs: io.now ?? Date.now,
		fetch: io.fetch,
	});
	if (slip.ok) return report(slip.decision, env, boxLabel);
	const record = {
		v: ROUTE_NOTICE_VERSION,
		workflow: workflowFile(env),
		slip: slip.usableSlip ? "used" : "refused",
		why: slip.why,
		refusedBy: "slip",
	};
	console.log(
		`::notice title=hobo-ci-route::${escapeCommand(JSON.stringify(record))}`,
	);
	throw new Error(
		`automatic dispatch requires a valid routing slip (${slip.why})`,
	);
}

/** The workflow file a run belongs to, from `GITHUB_WORKFLOW_REF`. */
export function workflowFile(env: NodeJS.ProcessEnv): string {
	const path = env.GITHUB_WORKFLOW_REF?.split("@")[0] ?? "";
	return path.slice(path.lastIndexOf("/") + 1) || (env.GITHUB_WORKFLOW ?? "");
}

/** A workflow command's message ends at a newline; `%` starts an escape. */
function escapeCommand(message: string): string {
	return message
		.replaceAll("%", "%25")
		.replaceAll("\r", "%0D")
		.replaceAll("\n", "%0A");
}

/** Version of the route notice consumed by CI health. */
export const ROUTE_NOTICE_VERSION = 2;

/**
 * The one-line record of a decision a monitor reads from the job's check run
 * (`::notice title=hobo-ci-route::{...}`): which tier and runner, what became
 * of the slip, and the reason for the relay's decision or the explicit pin.
 */
export function routeAnnotation(
	decision: RouteDecision,
	workflow: string,
): string {
	const slip = decision.slip;
	const record = {
		v: ROUTE_NOTICE_VERSION,
		workflow,
		tier: decision.tier,
		runner: decision.runner,
		slip: slip.kind,
		why: slip.kind === "used" ? slip.reason : slip.why,
		refusedBy: decision.refusedBy,
	};
	return `::notice title=hobo-ci-route::${escapeCommand(JSON.stringify(record))}`;
}

function report(
	decision: RouteDecision,
	env: NodeJS.ProcessEnv,
	boxLabel: string,
): RouteDecision {
	const line = `runner: ${decision.runner} (${decision.tier}): ${decision.reason}`;
	console.log(line);
	console.log(routeAnnotation(decision, workflowFile(env)));
	// The shards follow the run's class: trunk on trunk events, else the run's own.
	if (env.GITHUB_OUTPUT)
		appendFileSync(
			env.GITHUB_OUTPUT,
			`box_runner=${boxLabel}\nrunner=${decision.runner}\ntier=${decision.tier}\nshard_runner=${decision.runner}\n`,
		);
	if (env.GITHUB_STEP_SUMMARY)
		appendFileSync(env.GITHUB_STEP_SUMMARY, `${line}\n`);
	return decision;
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href)
	await main(process.argv.slice(2));
