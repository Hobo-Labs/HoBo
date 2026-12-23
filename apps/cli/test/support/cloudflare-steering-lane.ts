import { setTimeout as delay } from "node:timers/promises";

import {
	type CloudflareTrafficRouting,
	cloudflareTrafficRoutingProfile,
	createCloudflareTrafficRouting,
} from "@hobo/cloud-cloudflare/traffic-routing";
import {
	parseRoutingPlan,
	type RoutingArea,
	type RoutingPlan,
	type RoutingRegion,
} from "@hobo/core";
import { cloneAsJson, type JsonObject, type JsonValue } from "@hobo/core/json";
import { isJsonObject, isJsonString } from "@hobo/core/json-value";

const API = "https://api.cloudflare.com/client/v4";
const POLL_MS = 15_000;
const STABLE_OBSERVATIONS = 3;
const RTT_SAMPLES = 7;
const RTT_MARGIN_MS = 20;
const CLEANUP_ROUNDS = 5;
const NEVER_ANSWERED_CODE = "418";
const MINUTE = 60_000;

const REGIONS = Object.keys({
	"western-north-america": true,
	"eastern-north-america": true,
	"western-europe": true,
	"eastern-europe": true,
	"northern-south-america": true,
	"southern-south-america": true,
	oceania: true,
	"middle-east": true,
	"northern-africa": true,
	"southern-africa": true,
	"southern-asia": true,
	"southeast-asia": true,
	"northeast-asia": true,
} satisfies Record<RoutingRegion, true>);

type Origin = "a" | "b";
type Backend = Origin | "unhealthy";
type Sighting = Origin | "other" | "none";

export interface SteeringLaneSite {
	readonly accountId: string;
	readonly zoneId: string;
	readonly zoneName: string;
	readonly originA: string;
	readonly originB: string;
	readonly area: RoutingArea;
	readonly checkRegions: readonly string[];
}

export interface Observation {
	readonly body: string;
	readonly elapsedMs: number;
}

export interface SteeringLaneDeps {
	readonly apiToken: string;
	readonly fetchImpl: typeof fetch;
	readonly observe: (host: string) => Promise<Observation | null>;
	readonly sleep?: (ms: number) => Promise<void>;
	readonly now?: () => number;
}

export interface ScenarioEvidence {
	readonly scenario: string;
	readonly expected: Origin;
	readonly converged: boolean;
	readonly failure?: string;
	readonly readback?: string;
	readonly observations: readonly {
		readonly afterMs: number;
		readonly origin: Sighting;
	}[];
}

export interface SteeringLaneEvidence {
	readonly schema: "hobo.cloudflare-steering-evidence/v1";
	readonly run: string;
	readonly area: RoutingArea;
	readonly offerings: readonly string[];
	readonly failure?: string;
	readonly medianRttMs?: Readonly<Record<Origin, number>>;
	readonly scenarios: readonly ScenarioEvidence[];
	readonly cleanup: {
		readonly remaining: readonly string[];
		readonly failure?: string;
	};
}

interface Scenario {
	readonly name: string;
	readonly expected: Origin;
	readonly backends: readonly Backend[];
	readonly steering:
		| {
				readonly weightStrategy: "geography";
				readonly geographies: readonly {
					readonly areas: readonly string[];
					readonly backendIds: readonly Backend[];
				}[];
		  }
		| { readonly weightStrategy: "latency" };
	readonly deadlineMs: number;
}

interface Calibration {
	readonly bodies: Readonly<Record<Origin, string>>;
	readonly medianRttMs: Readonly<Record<Origin, number>>;
}

class LaneFailure extends Error {}

const UNEXPECTED = "unexpected failure";

async function wait(ms: number): Promise<void> {
	await delay(ms);
}

export function steeringLaneTag(run: string): string {
	return `hobo-live-${run}`;
}

export async function runSteeringLane(
	run: string,
	site: SteeringLaneSite,
	deps: SteeringLaneDeps,
): Promise<SteeringLaneEvidence> {
	const tag = steeringLaneTag(run);
	const cloudflare = createLaneApi(site, deps, tag);
	const offerings = cloudflareTrafficRoutingProfile(
		"geo-and-latency",
	).offerings.map(({ id }) => id);
	let calibration: Calibration | undefined;
	let failure: string | undefined;
	let scenarios: readonly ScenarioEvidence[] = [];
	try {
		const measured = await calibrate(site, deps);
		calibration = measured;
		const pools = await cloudflare.createPools();
		scenarios = await Promise.all(
			scenariosFor(site.area, measured).map((scenario) =>
				runScenario(scenario, { tag, site, deps, pools, measured }),
			),
		);
	} catch (error) {
		failure = error instanceof LaneFailure ? error.message : UNEXPECTED;
	}
	const cleanup = await cloudflare.cleanUp();
	return {
		schema: "hobo.cloudflare-steering-evidence/v1",
		run,
		area: site.area,
		offerings,
		...(failure === undefined ? undefined : { failure }),
		...(calibration ? { medianRttMs: calibration.medianRttMs } : undefined),
		scenarios,
		cleanup,
	};
}

function scenariosFor(
	area: RoutingArea,
	{ medianRttMs }: Calibration,
): readonly Scenario[] {
	const elsewhere = REGIONS.filter((region) => region !== area);
	const geography = (
		name: string,
		expected: Origin,
		here: readonly Backend[],
		backends: readonly Backend[],
		deadlineMs: number,
	): Scenario => ({
		name,
		expected,
		backends,
		steering: {
			weightStrategy: "geography",
			geographies: [
				{ areas: [area], backendIds: here },
				{ areas: elsewhere, backendIds: [other(expected)] },
			],
		},
		deadlineMs,
	});
	const nearer = medianRttMs.a < medianRttMs.b ? "a" : "b";
	return [
		geography("geography", "a", ["a"], ["b", "a"], 5 * MINUTE),
		geography("geography-swapped", "b", ["b"], ["a", "b"], 5 * MINUTE),
		geography(
			"geography-failover",
			"a",
			["unhealthy", "a"],
			["b", "unhealthy", "a"],
			8 * MINUTE,
		),
		{
			name: "latency",
			expected: nearer,
			backends: [other(nearer), nearer],
			steering: { weightStrategy: "latency" },
			deadlineMs: 20 * MINUTE,
		},
	];
}

function other(origin: Origin): Origin {
	return origin === "a" ? "b" : "a";
}

async function calibrate(
	site: SteeringLaneSite,
	deps: SteeringLaneDeps,
): Promise<Calibration> {
	const [a, b] = await Promise.all([
		measure("a", site.originA, deps),
		measure("b", site.originB, deps),
	]);
	if (a.body === b.body) {
		throw new LaneFailure("both origins answer with the same body");
	}
	if (Math.abs(a.rttMs - b.rttMs) < RTT_MARGIN_MS) {
		throw new LaneFailure(
			`the origins are within ${RTT_MARGIN_MS} ms of each other from here, so latency steering would prove nothing`,
		);
	}
	return {
		bodies: { a: a.body, b: b.body },
		medianRttMs: { a: a.rttMs, b: b.rttMs },
	};
}

async function measure(label: Origin, host: string, deps: SteeringLaneDeps) {
	const samples: Observation[] = [];
	for (let index = 0; index < RTT_SAMPLES; index += 1) {
		const sample = await deps.observe(host);
		if (!sample?.body) {
			throw new LaneFailure(`origin ${label} did not answer with a body`);
		}
		samples.push(sample);
	}
	const body = samples[0]?.body ?? "";
	if (samples.some((sample) => sample.body !== body)) {
		throw new LaneFailure(`origin ${label} does not answer with a stable body`);
	}
	const sorted = samples
		.map(({ elapsedMs }) => elapsedMs)
		.sort((left, right) => left - right);
	return { body, rttMs: sorted[Math.floor(sorted.length / 2)] ?? 0 };
}

async function runScenario(
	scenario: Scenario,
	context: {
		readonly tag: string;
		readonly site: SteeringLaneSite;
		readonly deps: SteeringLaneDeps;
		readonly pools: Readonly<Record<Backend, string>>;
		readonly measured: Calibration;
	},
): Promise<ScenarioEvidence> {
	const { site, deps, pools, measured } = context;
	const now = deps.now ?? Date.now;
	const sleep = deps.sleep ?? wait;
	const host = `${context.tag}-${scenario.name}.${site.zoneName}`;
	const observations: { afterMs: number; origin: Sighting }[] = [];
	const evidence = {
		scenario: scenario.name,
		expected: scenario.expected,
		observations,
	};
	let readback: string | undefined;
	try {
		const plan = planFor(scenario, host);
		const routing = createCloudflareTrafficRouting({
			apiToken: deps.apiToken,
			zoneId: site.zoneId,
			accountId: site.accountId,
			poolIdsByBackend: pools,
			healthChecksConfigured: true,
			trafficSteering: "geo-and-latency",
			apiBase: API,
			fetchImpl: deps.fetchImpl,
		});
		readback = await applyAndReadBack(routing, plan);
		const started = now();
		let stable = 0;
		while (stable < STABLE_OBSERVATIONS) {
			if (now() - started > scenario.deadlineMs) {
				throw new LaneFailure(
					`did not settle on origin ${scenario.expected} in ${scenario.deadlineMs / MINUTE} minutes`,
				);
			}
			await sleep(POLL_MS);
			const origin = sighting(await deps.observe(host), measured);
			observations.push({ afterMs: now() - started, origin });
			stable = origin === scenario.expected ? stable + 1 : 0;
		}
		return { ...evidence, readback, converged: true };
	} catch (error) {
		return {
			...evidence,
			...(readback === undefined ? undefined : { readback }),
			converged: false,
			failure: error instanceof LaneFailure ? error.message : UNEXPECTED,
		};
	}
}

async function applyAndReadBack(
	routing: CloudflareTrafficRouting,
	plan: RoutingPlan,
): Promise<string> {
	const applied = await routing.apply(plan);
	if (applied.realized !== "full") {
		throw new LaneFailure(
			`apply was ${applied.realized}: ${[...(applied.unmet ?? []), ...applied.notes].join("; ")}`,
		);
	}
	const status = await routing.status(plan.planId);
	if (!status?.active || status.realized !== "full") {
		throw new LaneFailure(
			`readback was ${status?.realized ?? "missing"}: ${status?.notes.join("; ") ?? ""}`,
		);
	}
	return status.realized;
}

function sighting(
	observation: Observation | null,
	{ bodies }: Calibration,
): Sighting {
	if (!observation) return "none";
	if (observation.body === bodies.a) return "a";
	return observation.body === bodies.b ? "b" : "other";
}

function planFor(scenario: Scenario, host: string): RoutingPlan {
	const backends = scenario.backends.map((id) => ({ id, service: host }));
	return parseRoutingPlan(
		cloneAsJson({
			planId: `plan:${host}`,
			intent: {
				service: host,
				tenantId: "tenant:live",
				rules: [{ backends, ...scenario.steering }],
			},
			backends,
			createdAt: "2026-01-01T00:00:00.000Z",
		}),
	);
}

function createLaneApi(
	site: SteeringLaneSite,
	deps: SteeringLaneDeps,
	tag: string,
) {
	const sleep = deps.sleep ?? wait;
	const account = `/accounts/${encodeURIComponent(site.accountId)}/load_balancers`;
	const collections = [
		{
			path: `/zones/${encodeURIComponent(site.zoneId)}/load_balancers`,
			label: "name",
		},
		{ path: `${account}/pools`, label: "name" },
		{ path: `${account}/monitors`, label: "description" },
	] as const;

	async function call(
		method: "GET" | "POST" | "DELETE",
		path: string,
		payload?: JsonObject,
	): Promise<{
		readonly ok: boolean;
		readonly result: JsonValue;
		readonly pages: number;
	}> {
		const response = await deps.fetchImpl(`${API}${path}`, {
			method,
			headers: {
				accept: "application/json",
				authorization: `Bearer ${deps.apiToken}`,
				...(payload ? { "content-type": "application/json" } : undefined),
			},
			...(payload ? { body: JSON.stringify(payload) } : undefined),
		});
		const body = cloneAsJson(await response.json().catch(() => null));
		const ok = response.ok && isJsonObject(body) && body.success === true;
		const info = ok ? body.result_info : undefined;
		const pages = isJsonObject(info) ? Number(info.total_pages ?? 1) : 1;
		return { ok, result: ok ? (body.result ?? null) : null, pages };
	}

	async function create(path: string, what: string, payload: JsonObject) {
		const { result } = await call("POST", path, payload);
		if (isJsonObject(result) && isJsonString(result.id)) return result.id;
		throw new LaneFailure(`Cloudflare did not create the ${what}`);
	}

	async function list(path: string): Promise<readonly JsonValue[]> {
		const entries: JsonValue[] = [];
		let page = 1;
		let pages = 1;
		while (page <= pages) {
			const listed = await call("GET", `${path}?page=${page}`);
			if (!listed.ok || !Array.isArray(listed.result)) {
				throw new LaneFailure("Cloudflare did not list the lane's resources");
			}
			entries.push(...listed.result);
			pages = listed.pages;
			page += 1;
		}
		return entries;
	}

	async function tagged() {
		const found: { readonly path: string; readonly name: string }[] = [];
		for (const { path, label } of collections) {
			for (const entry of await list(path)) {
				if (!isJsonObject(entry) || !isJsonString(entry.id)) continue;
				const name = entry[label];
				if (!isJsonString(name) || !name.startsWith(`${tag}-`)) continue;
				found.push({
					path: `${path}/${encodeURIComponent(entry.id)}`,
					name,
				});
			}
		}
		return found;
	}

	return {
		async createPools(): Promise<Readonly<Record<Backend, string>>> {
			const monitor = (kind: string, expectedCodes: string) =>
				create(`${account}/monitors`, `${kind} monitor`, {
					type: "http",
					description: `${tag}-${kind}-monitor`,
					method: "GET",
					path: "/",
					expected_codes: expectedCodes,
					interval: 60,
					timeout: 5,
					retries: 1,
				});
			const passing = await monitor("passing", "200");
			const failing = await monitor("failing", NEVER_ANSWERED_CODE);
			const pool = (backend: Backend, address: string, monitorId: string) =>
				create(`${account}/pools`, `${backend} pool`, {
					name: `${tag}-${backend}`,
					origins: [{ name: backend, address, enabled: true, weight: 1 }],
					enabled: true,
					minimum_origins: 1,
					monitor: monitorId,
					check_regions: [...site.checkRegions],
				});
			return {
				a: await pool("a", site.originA, passing),
				b: await pool("b", site.originB, passing),
				unhealthy: await pool("unhealthy", site.originB, failing),
			};
		},
		async cleanUp(): Promise<SteeringLaneEvidence["cleanup"]> {
			let outcome: SteeringLaneEvidence["cleanup"] = { remaining: [] };
			for (let round = 0; round < CLEANUP_ROUNDS; round += 1) {
				if (round > 0) await sleep(POLL_MS);
				try {
					for (const { path } of await tagged()) await call("DELETE", path);
					const remaining = (await tagged()).map(({ name }) =>
						name.replace(`.${site.zoneName}`, ""),
					);
					outcome = { remaining };
					if (remaining.length === 0) return outcome;
				} catch (error) {
					outcome = {
						remaining: outcome.remaining,
						failure: error instanceof LaneFailure ? error.message : UNEXPECTED,
					};
				}
			}
			return outcome;
		},
	};
}
