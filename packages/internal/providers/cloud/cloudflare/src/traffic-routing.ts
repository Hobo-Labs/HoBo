import {
	type ApplyResult,
	createTrafficRoutingMeteringEvent,
	type MeteringBus,
	parseApplyResult,
	parseRevokeResult,
	parseRoutingStatus,
	type RoutingPlan,
	type RoutingPlanId,
	type RoutingRegion,
	type RoutingRule,
	type TrafficRoutingCapability,
	type TrafficRoutingPort,
} from "@hobo/core";
import { cloneAsJson, type JsonObject, type JsonValue } from "@hobo/core/json";
import {
	isJsonBoolean,
	isJsonObject,
	isJsonString,
} from "@hobo/core/json-value";
import {
	type ParsedUnitFraction,
	parseUnitFraction,
} from "./_generated/cue/data_models/parse.js";
import {
	type CloudflareRequest,
	findOwned,
	listLoadBalancing,
	poolName,
	routeMarker,
	sanitizeName,
} from "./traffic-routing-inventory.js";
import type { CloudflareTrafficSteering } from "./traffic-routing-offerings.js";

export interface CloudflareBackendHealthObservation {
	readonly backendId: string;
	readonly healthy?: boolean;
	readonly poolId?: string;
	readonly notes?: readonly string[];
}

export interface CloudflareTrafficRouting extends TrafficRoutingPort {
	readonly provider: "cloudflare";
	readonly revoke: NonNullable<TrafficRoutingPort["revoke"]>;
	/**
	 * observe.health: fetch pool health for an applied plan (or explicit pool map).
	 * Returns empty when credentials/account/pools are unavailable.
	 */
	observeHealth(
		planId: RoutingPlanId,
		poolIdsByBackend?: Readonly<Record<string, string>>,
	): Promise<readonly CloudflareBackendHealthObservation[]>;
}

export interface CloudflareTrafficRoutingOptions {
	/** API token with Load Balancing edit permission. Never logged or metered. */
	readonly apiToken?: string;
	readonly zoneId: string;
	/**
	 * Account id for pool create (POST /accounts/{id}/load_balancers/pools).
	 * Required when backends are not pre-mapped via `poolIdsByBackend`.
	 */
	readonly accountId?: string;
	/** Existing Cloudflare pool IDs keyed by HoBo backend ID (brownfield). */
	readonly poolIdsByBackend?: Readonly<Record<string, string>>;
	/** Existing Cloudflare load-balancer IDs keyed by HoBo plan ID (brownfield). */
	readonly loadBalancerIdsByPlan?: Readonly<Record<string, string>>;
	/**
	 * Delete pools created by this adapter on revoke. Default false (retain pools).
	 * Pre-mapped brownfield pools are never deleted.
	 */
	readonly deleteCreatedPoolsOnRevoke?: boolean;
	/** True only when every mapped/created pool has an independently configured monitor. */
	readonly healthChecksConfigured?: boolean;
	readonly trafficSteering?: CloudflareTrafficSteering;
	readonly proxied?: boolean;
	readonly apiBase?: string;
	readonly fetchImpl?: typeof fetch;
	readonly metering?: MeteringBus;
}

interface AppliedPlan {
	readonly externalId: string;
	readonly mapped: boolean;
	readonly plan: RoutingPlan;
	readonly fingerprint: string;
	readonly expected: ReturnType<typeof cloudflareLoadBalancer>;
	readonly result: ApplyResult;
	readonly marker: string;
	readonly poolIdsByBackend: Readonly<Record<string, string>>;
	revoked: boolean;
	supersededBy?: RoutingPlanId;
}

export function createCloudflareTrafficRouting(
	options: CloudflareTrafficRoutingOptions,
): CloudflareTrafficRouting {
	const token = options.apiToken?.trim();
	const base = (
		options.apiBase ?? "https://api.cloudflare.com/client/v4"
	).replace(/\/+$/u, "");
	const fetchImpl = options.fetchImpl ?? globalThis.fetch;
	const applied = new Map<RoutingPlanId, AppliedPlan>();

	const loadBalancersPath = `/zones/${encodeURIComponent(options.zoneId)}/load_balancers`;

	const request: CloudflareRequest = async (path, init) => {
		if (!token || !fetchImpl) return { ok: false, status: 0, body: null };
		try {
			const response = await fetchImpl(`${base}${path}`, {
				...init,
				headers: {
					accept: "application/json",
					authorization: `Bearer ${token}`,
					...(init?.body === undefined
						? undefined
						: { "content-type": "application/json" }),
					...headersObject(init?.headers),
				},
			});
			return {
				ok: response.ok,
				status: response.status,
				// SAFETY: assertion required at this I/O or test boundary.
				body: cloneAsJson(await response.json().catch(() => null)),
			};
		} catch {
			return { ok: false, status: 0, body: null };
		}
	};

	return {
		provider: "cloudflare",
		async apply(plan) {
			if (!token) {
				const result = resultFor(
					plan,
					"none",
					0,
					["credentials"],
					["Cloudflare API token is required"],
				);
				await meter(options.metering, plan, "deny");
				return result;
			}
			if (!isDnsHostname(plan.intent.service)) {
				const result = resultFor(
					plan,
					"none",
					0,
					["service-hostname"],
					["Cloudflare load balancers require a DNS hostname"],
				);
				await meter(options.metering, plan, "deny");
				return result;
			}
			const fingerprint = JSON.stringify(plan);
			const previous = applied.get(plan.planId);
			if (
				previous &&
				!previous.revoked &&
				previous.fingerprint !== fingerprint
			) {
				const result = resultFor(
					plan,
					"none",
					0,
					["plan-id-conflict"],
					["planId is already active with different routing content"],
				);
				await meter(options.metering, plan, "deny");
				return result;
			}

			const { realizable, unmet } = supportedRule(plan, options);
			if (!realizable) {
				const result = resultFor(plan, "none", 0, unmet, [
					"Cloudflare cannot safely realize the declared routing rules",
				]);
				await meter(options.metering, plan, "deny");
				return result;
			}

			const { rule, policy } = realizable;
			const refuse = async (refusal: Refusal) => {
				const result = resultFor(
					plan,
					"none",
					0,
					[...unmet, ...refusal.unmet],
					refusal.notes,
				);
				await meter(options.metering, plan, "deny");
				return result;
			};
			const targets = poolTargets(rule, options);
			if (!targets.ok) return refuse(targets);

			const marker = routeMarker(options.zoneId, plan);
			const mappedLb = options.loadBalancerIdsByPlan?.[plan.planId]?.trim();
			const loadBalancer = mappedLb
				? ({ ok: true, id: mappedLb } as const)
				: await findLoadBalancer(
						request,
						loadBalancersPath,
						plan.intent.service,
						marker,
					);
			if (!loadBalancer.ok) return refuse(loadBalancer);

			const poolResolution = await resolvePools(
				targets.targets,
				marker,
				options,
				request,
			);
			if (!poolResolution.ok) return refuse(poolResolution);

			const expected = cloudflareLoadBalancer(
				plan,
				rule,
				policy,
				poolResolution.poolIds,
				options.proxied,
			);
			const existingId = loadBalancer.id;
			const response = await request(
				existingId
					? `${loadBalancersPath}/${encodeURIComponent(existingId)}`
					: loadBalancersPath,
				{
					method: existingId ? "PUT" : "POST",
					body: JSON.stringify(
						mappedLb ? expected : { ...expected, description: marker },
					),
				},
			);
			const externalId = existingId ?? cloudflareResultId(response.body);

			if (!externalId || !response.ok || !cloudflareSuccess(response.body)) {
				const result = resultFor(
					plan,
					"none",
					0,
					["provider-api"],
					[providerFailure("apply", response.status)],
				);
				await meter(options.metering, plan, "deny");
				return result;
			}

			const realized = unmet.length === 0 ? "full" : "partial";
			const result = resultFor(
				plan,
				realized,
				1,
				unmet,
				realized === "full"
					? existingId === undefined
						? ["Cloudflare load balancer created"]
						: []
					: ["Cloudflare applied the provider-safe subset of the routing plan"],
				capabilitiesFor(rule, policy, options.healthChecksConfigured === true),
			);
			const poolIdsByBackend: Record<string, string> = {};
			for (const [index, backend] of rule.backends.entries()) {
				const poolId = poolResolution.poolIds[index];
				if (poolId) poolIdsByBackend[backend.id] = poolId;
			}
			for (const other of applied.values())
				if (other.externalId === externalId && !other.revoked)
					other.supersededBy = plan.planId;
			applied.set(plan.planId, {
				externalId,
				mapped: Boolean(mappedLb),
				plan,
				fingerprint,
				expected,
				result,
				marker,
				poolIdsByBackend,
				revoked: false,
			});
			await meter(
				options.metering,
				plan,
				realized === "full" ? "apply" : "degraded",
			);
			return result;
		},
		async observeHealth(planId, poolIdsByBackend) {
			const current = applied.get(planId);
			const map =
				poolIdsByBackend ??
				current?.poolIdsByBackend ??
				options.poolIdsByBackend ??
				{};
			const accountId = options.accountId?.trim();
			if (!token || !accountId) return [];
			const observations: CloudflareBackendHealthObservation[] = [];
			for (const [backendId, poolId] of Object.entries(map)) {
				if (!poolId?.trim()) continue;
				const response = await request(
					`/accounts/${encodeURIComponent(accountId)}/load_balancers/pools/${encodeURIComponent(poolId.trim())}/health`,
				);
				if (!response.ok || !cloudflareSuccess(response.body)) {
					observations.push({
						backendId,
						poolId: poolId.trim(),
						notes: [providerFailure("pool-health", response.status)],
					});
					continue;
				}
				const healthy = cloudflarePoolHealthy(response.body);
				observations.push({
					backendId,
					poolId: poolId.trim(),
					...(healthy === undefined ? undefined : { healthy }),
				});
			}
			return observations;
		},
		async status(planId) {
			const current = applied.get(planId);
			if (!current) return null;
			if (current.revoked) {
				return parseRoutingStatus(
					cloneAsJson({
						planId,
						active: false,
						realized: "none",
						notes: ["routing plan revoked"],
					}),
				);
			}
			const response = await request(
				`${loadBalancersPath}/${encodeURIComponent(current.externalId)}`,
			);
			if (!response.ok || !cloudflareSuccess(response.body)) {
				return parseRoutingStatus(
					cloneAsJson({
						planId,
						active: false,
						realized: "partial",
						notes: [providerFailure("status", response.status)],
					}),
				);
			}
			const active = cloudflareEnabled(response.body);
			const matches =
				active && cloudflareObservedMatches(response.body, current.expected);
			return parseRoutingStatus(
				cloneAsJson({
					planId,
					active,
					realized: !active
						? "none"
						: matches
							? current.result.realized
							: "partial",
					notes: !active
						? ["Cloudflare route is disabled"]
						: matches
							? current.result.notes
							: ["Cloudflare observed configuration does not match the plan"],
				}),
			);
		},
		async revoke(planId) {
			if (!token) {
				return parseRevokeResult(
					cloneAsJson({
						ok: false,
						notes: ["Cloudflare API token is required"],
					}),
				);
			}
			const current = applied.get(planId);
			if (!current) {
				return parseRevokeResult(
					cloneAsJson({
						ok: false,
						notes: ["routing plan not found"],
					}),
				);
			}
			if (current.revoked)
				return parseRevokeResult(cloneAsJson({ ok: true, notes: [] }));
			if (current.supersededBy !== undefined) {
				current.revoked = true;
				return parseRevokeResult(
					cloneAsJson({
						ok: true,
						notes: [`routing plan ${current.supersededBy} serves this route`],
					}),
				);
			}
			if (current.mapped)
				return parseRevokeResult(
					cloneAsJson({
						ok: false,
						notes: [
							`load balancer ${current.externalId} is mapped by loadBalancerIdsByPlan, so HoBo did not delete it and it still serves this route; change its configuration or delete it yourself`,
						],
					}),
				);
			const response = await request(
				`${loadBalancersPath}/${encodeURIComponent(current.externalId)}`,
				{ method: "DELETE" },
			);
			const failure = deleted(response)
				? await deleteCreatedPools(current.marker, options, request)
				: providerFailure("revoke", response.status);
			if (failure !== undefined)
				return parseRevokeResult(cloneAsJson({ ok: false, notes: [failure] }));
			current.revoked = true;
			return parseRevokeResult(cloneAsJson({ ok: true, notes: [] }));
		},
	};
}

type SteeringPolicy = "random" | "geo" | "dynamic_latency";

interface Steering {
	readonly policy: SteeringPolicy | null;
	readonly unmet: readonly string[];
}

const CLOUDFLARE_REGION_CODES = {
	"western-north-america": "WNAM",
	"eastern-north-america": "ENAM",
	"western-europe": "WEU",
	"eastern-europe": "EEU",
	"northern-south-america": "NSAM",
	"southern-south-america": "SSAM",
	oceania: "OC",
	"middle-east": "ME",
	"northern-africa": "NAF",
	"southern-africa": "SAF",
	"southern-asia": "SAS",
	"southeast-asia": "SEAS",
	"northeast-asia": "NEAS",
} as const satisfies Record<RoutingRegion, string>;

const CLIENT_LOCATION = { mode: "resolver_ip", prefer_ecs: "geo" } as const;

const REGION_CODE_BY_AREA = new Map<string, string>(
	Object.entries(CLOUDFLARE_REGION_CODES),
);

function supportedRule(
	plan: RoutingPlan,
	options: CloudflareTrafficRoutingOptions,
) {
	const supported = plan.intent.rules.filter(
		(rule) => !hasEffectiveMatch(rule),
	);
	const unmet: string[] = [];
	for (const [index, rule] of plan.intent.rules.entries()) {
		if (rule.match?.pathPrefix) unmet.push(`rules[${index}].path-prefix`);
		if (rule.match?.headers) unmet.push(`rules[${index}].header-match`);
	}
	if (supported.length > 1) unmet.push("multiple-rules");
	if (plan.intent.availability) unmet.push("availability-constraints");
	if (plan.intent.resiliency) unmet.push("resiliency");
	const rule = supported[0];
	if (!rule) return { realizable: null, unmet: [...new Set(unmet)] };
	const { policy, unmet: steeringUnmet } = steeringFor(rule, options);
	return {
		realizable: policy ? { rule, policy } : null,
		unmet: [...new Set([...unmet, ...steeringUnmet])],
	};
}

function steeringFor(
	rule: RoutingRule,
	options: CloudflareTrafficRoutingOptions,
): Steering {
	const monitored = options.healthChecksConfigured === true;
	const entitled = options.trafficSteering === "geo-and-latency";
	const unavailable = `weightStrategy:${rule.weightStrategy}`;
	switch (rule.weightStrategy) {
		case "static":
			return { policy: "random", unmet: [] };
		case "prefer-healthy":
			return {
				policy: "random",
				unmet: monitored ? [] : ["health-monitoring"],
			};
		case "geography":
			return entitled
				? {
						policy: "geo",
						unmet: [
							...ignoredWeights(rule),
							...(monitored || !namesFailover(rule)
								? []
								: ["health-monitoring"]),
						],
					}
				: { policy: null, unmet: [unavailable, "plan:traffic-steering"] };
		case "latency": {
			const missing = [
				...(entitled ? [] : ["plan:traffic-steering"]),
				...(monitored ? [] : ["health-monitoring"]),
			];
			return missing.length === 0
				? { policy: "dynamic_latency", unmet: ignoredWeights(rule) }
				: { policy: "random", unmet: [unavailable, ...missing] };
		}
		default:
			return { policy: "random", unmet: [unavailable] };
	}
}

function namesFailover(rule: RoutingRule): boolean {
	return (rule.geographies ?? []).some(
		({ backendIds }) => backendIds.length > 1,
	);
}

function ignoredWeights(rule: RoutingRule): readonly string[] {
	return new Set(rule.backends.map(({ weight }) => weight ?? 1)).size > 1
		? ["weighted-backends"]
		: [];
}

function capabilitiesFor(
	rule: RoutingRule,
	policy: SteeringPolicy,
	healthChecksConfigured: boolean,
): TrafficRoutingCapability[] {
	switch (policy) {
		case "geo":
			return healthChecksConfigured
				? ["geography-aware", "health-aware"]
				: ["geography-aware"];
		case "dynamic_latency":
			return ["latency-aware", "health-aware"];
		case "random":
			return rule.weightStrategy === "prefer-healthy" && healthChecksConfigured
				? ["weighted-backends", "health-aware"]
				: ["weighted-backends"];
	}
}

function cloudflareLoadBalancer(
	plan: RoutingPlan,
	rule: RoutingRule,
	policy: SteeringPolicy,
	poolIds: readonly string[],
	proxied: boolean | undefined,
) {
	const base = {
		name: plan.intent.service,
		default_pools: poolIds,
		fallback_pool: poolIds[0],
		enabled: true,
		...(proxied === undefined ? undefined : { proxied }),
	};
	switch (policy) {
		case "random": {
			const shares = cloudflarePoolShares(rule);
			return {
				...base,
				steering_policy: policy,
				random_steering: {
					pool_weights: Object.fromEntries(
						poolIds.map((poolId, index) => [poolId, shares[index]]),
					),
				},
			};
		}
		case "geo":
			return {
				...base,
				steering_policy: policy,
				location_strategy: CLIENT_LOCATION,
				...geographyPools(rule, poolIds),
			};
		case "dynamic_latency":
			return { ...base, steering_policy: policy };
	}
}

function geographyPools(rule: RoutingRule, poolIds: readonly string[]) {
	const poolFor = (backendId: string) =>
		poolIds[rule.backends.findIndex(({ id }) => id === backendId)];
	const regionPools: Record<string, readonly string[]> = {};
	const countryPools: Record<string, readonly string[]> = {};
	for (const { areas, backendIds } of rule.geographies ?? []) {
		const pools = backendIds.flatMap((id) => poolFor(id) ?? []);
		for (const area of areas) {
			const region = REGION_CODE_BY_AREA.get(area);
			if (region) regionPools[region] = pools;
			else countryPools[area] = pools;
		}
	}
	return { region_pools: regionPools, country_pools: countryPools };
}

interface Refusal {
	readonly ok: false;
	readonly unmet: readonly string[];
	readonly notes: readonly string[];
}

type PoolTarget =
	| { readonly backendId: string; readonly mappedId: string }
	| {
			readonly backendId: string;
			readonly mappedId?: never;
			readonly address: string;
			readonly poolsPath: string;
	  };

function poolTargets(
	rule: RoutingRule,
	options: CloudflareTrafficRoutingOptions,
): Refusal | { readonly ok: true; readonly targets: readonly PoolTarget[] } {
	const targets: PoolTarget[] = [];
	const accountId = options.accountId?.trim();
	for (const backend of rule.backends) {
		const mappedId = options.poolIdsByBackend?.[backend.id]?.trim();
		if (mappedId) {
			targets.push({ backendId: backend.id, mappedId });
			continue;
		}
		if (!backend.endpoint) {
			return {
				ok: false,
				unmet: [`pool:${backend.id}`, `endpoint:${backend.id}`],
				notes: [
					"Cloudflare pool create requires a backend endpoint when no pool mapping is provided",
				],
			};
		}
		if (!accountId) {
			return {
				ok: false,
				unmet: [`pool:${backend.id}`, "accountId"],
				notes: [
					"Cloudflare accountId is required to create pools (or supply poolIdsByBackend)",
				],
			};
		}
		const origin = poolOrigin(backend.endpoint);
		if (!origin) {
			return {
				ok: false,
				unmet: [`endpoint:${backend.id}`],
				notes: ["backend endpoint must be an absolute HTTP(S) URL with host"],
			};
		}
		targets.push({
			backendId: backend.id,
			address: origin.address,
			poolsPath: poolsPathOf(accountId),
		});
	}
	const mapped = targets.flatMap(({ mappedId }) => mappedId ?? []);
	const duplicates = mapped
		.filter((poolId, index) => mapped.indexOf(poolId) !== index)
		.map((poolId) => `duplicate-pool:${poolId}`);
	return duplicates.length > 0
		? {
				ok: false,
				unmet: [...new Set(duplicates)],
				notes: ["Cloudflare pool ids must be unique across backends"],
			}
		: { ok: true, targets };
}

function poolsPathOf(accountId: string): string {
	return `/accounts/${encodeURIComponent(accountId)}/load_balancers/pools`;
}

async function findLoadBalancer(
	request: CloudflareRequest,
	path: string,
	service: string,
	marker: string,
): Promise<Refusal | { readonly ok: true; readonly id: string | undefined }> {
	const inventory = await listLoadBalancing(request, path);
	if (!inventory.ok) {
		return {
			ok: false,
			unmet: ["provider-api", "load-balancer-list"],
			notes: [providerFailure("load-balancer-list", inventory.status)],
		};
	}
	const found = findOwned(inventory.resources, service, marker);
	return found.kind === "conflict"
		? {
				ok: false,
				unmet: ["load-balancer-conflict"],
				notes: [
					"the hostname already has a load balancer HoBo did not create for this route; map it with loadBalancerIdsByPlan to let HoBo replace its configuration",
				],
			}
		: { ok: true, id: found.kind === "owned" ? found.id : undefined };
}

async function resolvePools(
	targets: readonly PoolTarget[],
	marker: string,
	options: CloudflareTrafficRoutingOptions,
	request: CloudflareRequest,
): Promise<Refusal | { readonly ok: true; readonly poolIds: string[] }> {
	const listed = targets.find((target) => target.mappedId === undefined);
	const inventory =
		listed?.mappedId === undefined && listed
			? await listLoadBalancing(request, listed.poolsPath)
			: ({ ok: true, resources: [] } as const);
	if (!inventory.ok) {
		return {
			ok: false,
			unmet: ["provider-api", "pool-list"],
			notes: [providerFailure("pool-list", inventory.status)],
		};
	}
	const mapped = new Set(Object.values(options.poolIdsByBackend ?? {}));
	const located = targets.map((target) => {
		if (target.mappedId !== undefined) return target;
		const name = poolName(marker, target.backendId, target.address);
		return {
			...target,
			name,
			found: findOwned(inventory.resources, name, marker, target.address),
		};
	});
	const conflicts = located.flatMap((target) =>
		target.mappedId === undefined &&
		(target.found.kind === "conflict" ||
			(target.found.kind === "owned" && mapped.has(target.found.id)))
			? [`pool-conflict:${target.backendId}`]
			: [],
	);
	if (conflicts.length > 0) {
		return {
			ok: false,
			unmet: conflicts,
			notes: [
				"a pool with the route's name differs from the one HoBo creates; map it with poolIdsByBackend or rename it",
			],
		};
	}
	const poolIds: string[] = [];
	for (const target of located) {
		if (target.mappedId !== undefined) {
			poolIds.push(target.mappedId);
			continue;
		}
		if (target.found.kind === "owned") {
			poolIds.push(target.found.id);
			continue;
		}
		const create = await request(target.poolsPath, {
			method: "POST",
			body: JSON.stringify({
				name: target.name,
				description: marker,
				origins: [
					{
						name: sanitizeName(target.backendId),
						address: target.address,
						enabled: true,
						weight: SOLE_ORIGIN_SHARE,
					},
				],
				enabled: true,
				minimum_origins: 1,
			}),
		});
		const poolId = cloudflareResultId(create.body);
		if (!create.ok || !cloudflareSuccess(create.body) || !poolId) {
			return {
				ok: false,
				unmet: ["provider-api", `pool-create:${target.backendId}`],
				notes: [providerFailure("pool-create", create.status)],
			};
		}
		poolIds.push(poolId);
	}
	return { ok: true, poolIds };
}

async function deleteCreatedPools(
	marker: string,
	options: CloudflareTrafficRoutingOptions,
	request: CloudflareRequest,
): Promise<string | undefined> {
	const accountId = options.accountId?.trim();
	if (options.deleteCreatedPoolsOnRevoke !== true || !accountId)
		return undefined;
	const poolsPath = poolsPathOf(accountId);
	const inventory = await listLoadBalancing(request, poolsPath);
	if (!inventory.ok) return providerFailure("pool-list", inventory.status);
	const mapped = new Set(Object.values(options.poolIdsByBackend ?? {}));
	for (const pool of inventory.resources) {
		if (pool.description !== marker || mapped.has(pool.id)) continue;
		const response = await request(
			`${poolsPath}/${encodeURIComponent(pool.id)}`,
			{ method: "DELETE" },
		);
		if (!deleted(response))
			return providerFailure("pool-delete", response.status);
	}
	return undefined;
}

function deleted({
	ok,
	status,
	body,
}: Awaited<ReturnType<CloudflareRequest>>): boolean {
	return status === 404 || (ok && cloudflareSuccess(body));
}

function poolOrigin(endpoint: string): { readonly address: string } | null {
	try {
		const url = new URL(endpoint);
		if (url.protocol !== "http:" && url.protocol !== "https:") return null;
		return { address: url.hostname };
	} catch {
		return null;
	}
}

function cloudflareResultId(body: JsonValue): string | undefined {
	if (!isJsonObject(body) || body.success !== true) return undefined;
	const result = body.result;
	if (!result || !isJsonObject(result)) return undefined;
	const id = result.id;
	return isJsonString(id) && id.trim().length > 0 ? id.trim() : undefined;
}

function cloudflarePoolHealthy(body: JsonValue): boolean | undefined {
	if (!isJsonObject(body) || body.success !== true) return undefined;
	const result = body.result;
	if (!result || !isJsonObject(result)) return undefined;
	const pool = result;
	if (isJsonBoolean(pool.healthy)) return pool.healthy;
	// Some CF responses nest health under pop_health.*.healthy
	if (pool.pop_health && isJsonObject(pool.pop_health)) {
		// SAFETY: assertion required at this I/O or test boundary.
		const values = Object.values(pool.pop_health as JsonObject);
		const flags = values
			.map((entry) =>
				isJsonObject(entry) && isJsonBoolean(entry.healthy)
					? entry.healthy
					: undefined,
			)
			.filter((flag): flag is boolean => isJsonBoolean(flag));
		if (flags.length === 0) return undefined;
		return flags.every(Boolean);
	}
	return undefined;
}

const SOLE_ORIGIN_SHARE: ParsedUnitFraction = parseUnitFraction(1);

function cloudflarePoolShares(
	rule: RoutingRule,
): readonly ParsedUnitFraction[] {
	const weights = rule.backends.map(({ weight }) => weight ?? 1);
	const total = weights.reduce((sum, weight) => sum + weight, 0);
	return weights.map((weight) =>
		parseUnitFraction(total === 0 ? 1 / weights.length : weight / total),
	);
}

function hasEffectiveMatch(rule: RoutingRule): boolean {
	return Boolean(
		rule.match?.pathPrefix ||
			(rule.match?.headers && Object.keys(rule.match.headers).length > 0),
	);
}

function resultFor(
	plan: RoutingPlan,
	realized: "full" | "partial" | "none",
	appliedRules: number,
	unmet: readonly string[],
	notes: readonly string[],
	capabilities: readonly TrafficRoutingCapability[] = [],
) {
	return parseApplyResult(
		cloneAsJson({
			planId: plan.planId,
			provider: "cloudflare",
			realized,
			notes,
			appliedRules,
			...(unmet.length === 0 ? undefined : { unmet: [...new Set(unmet)] }),
			capabilities,
		}),
	);
}

async function meter(
	metering: MeteringBus | undefined,
	plan: RoutingPlan,
	outcome: "apply" | "degraded" | "deny",
) {
	try {
		await metering?.emit(
			createTrafficRoutingMeteringEvent({
				tenantId: plan.intent.tenantId,
				planId: plan.planId,
				provider: "cloudflare",
				outcome,
			}),
		);
	} catch {
		// Provider realization remains authoritative when observation delivery fails.
	}
}

function cloudflareEnabled(body: JsonValue): boolean {
	if (!isJsonObject(body) || body.success !== true) return false;
	const result = body.result;
	return isJsonObject(result) && result.enabled === true;
}

function cloudflareSuccess(body: JsonValue): boolean {
	return isJsonObject(body) && body.success === true;
}

function cloudflareObservedMatches(
	body: JsonValue,
	expected: ReturnType<typeof cloudflareLoadBalancer>,
): boolean {
	if (!isJsonObject(body) || body.success !== true) return false;
	const result = body.result;
	if (!isJsonObject(result)) return false;
	return (
		result.name === expected.name &&
		result.steering_policy === expected.steering_policy &&
		sameStringArray(result.default_pools, expected.default_pools) &&
		result.fallback_pool === expected.fallback_pool &&
		(expected.proxied === undefined || result.proxied === expected.proxied) &&
		sameSteering(result, expected)
	);
}

function sameSteering(
	result: JsonObject,
	expected: ReturnType<typeof cloudflareLoadBalancer>,
): boolean {
	switch (expected.steering_policy) {
		case "random":
			return (
				isJsonObject(result.random_steering) &&
				sameNumberRecord(
					result.random_steering.pool_weights,
					expected.random_steering.pool_weights,
				)
			);
		case "geo":
			return (
				isJsonObject(result.location_strategy) &&
				result.location_strategy.mode === expected.location_strategy.mode &&
				result.location_strategy.prefer_ecs ===
					expected.location_strategy.prefer_ecs &&
				samePoolRecord(result.region_pools, expected.region_pools) &&
				samePoolRecord(result.country_pools, expected.country_pools)
			);
		case "dynamic_latency":
			return true;
	}
}

function samePoolRecord(
	value: JsonValue | undefined,
	expected: Readonly<Record<string, readonly string[]>>,
): boolean {
	const observed = isJsonObject(value) ? value : {};
	const expectedEntries = Object.entries(expected);
	return (
		Object.keys(observed).length === expectedEntries.length &&
		expectedEntries.every(([area, pools]) =>
			sameStringArray(
				Object.hasOwn(observed, area) ? observed[area] : undefined,
				pools,
			),
		)
	);
}

function sameStringArray(
	value: JsonValue | undefined,
	expected: readonly string[],
): boolean {
	return (
		Array.isArray(value) &&
		value.length === expected.length &&
		value.every((entry, index) => entry === expected[index])
	);
}

function sameNumberRecord(
	value: JsonValue | undefined,
	expected: Readonly<Record<string, number | undefined>>,
): boolean {
	if (!value || !isJsonObject(value)) return false;
	// SAFETY: assertion required at this I/O or test boundary.
	const observed = value as JsonObject;
	const expectedKeys = Object.keys(expected);
	return (
		Object.keys(observed).length === expectedKeys.length &&
		expectedKeys.every(
			(key) =>
				(Object.hasOwn(observed, key) ? observed[key] : undefined) ===
				expected[key],
		)
	);
}

function isDnsHostname(value: string): boolean {
	return (
		value.length <= 253 &&
		value.includes(".") &&
		value
			.split(".")
			.every(
				(label) =>
					label.length > 0 &&
					label.length <= 63 &&
					/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/iu.test(label),
			)
	);
}

function providerFailure(operation: string, status: number): string {
	return status === 0
		? `Cloudflare ${operation} request failed`
		: `Cloudflare ${operation} failed (HTTP ${status})`;
}

function headersObject(
	headers: HeadersInit | undefined,
): Record<string, string> {
	if (!headers) return {};
	return Object.fromEntries(new Headers(headers).entries());
}

export {
	CLOUDFLARE_TRAFFIC_ROUTING_PROFILE,
	type CloudflareTrafficSteering,
	cloudflareTrafficRoutingProfile,
} from "./traffic-routing-offerings.js";
