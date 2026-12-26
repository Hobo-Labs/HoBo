import {
	type ApplyResult,
	canonicalJson,
	createTrafficRoutingMeteringEvent,
	type MeteringBus,
	parseApplyResult,
	parseRevokeResult,
	parseRoutingStatus,
	type RoutingPlan,
	type RoutingPlanId,
	type TrafficRoutingCapability,
	type TrafficRoutingPort,
} from "@hobo/core";
import {
	cloneAsJson,
	isJsonString,
	type JsonObject,
	type JsonValue,
} from "@hobo/core/json";
import { isJsonObject } from "@hobo/core/json-value";
import {
	listRoutes,
	type RollingReleaseConfig,
	readRoutes,
	rollingReleaseConfig,
	routeOwner,
	sameRollingRelease,
	type VercelRequest,
} from "./traffic-routing-ownership.js";

export type VercelTrafficMode = "rolling-release" | "rewrites" | "auto";

export interface VercelTrafficRouting extends TrafficRoutingPort {
	readonly provider: "vercel";
	readonly revoke: NonNullable<TrafficRoutingPort["revoke"]>;
}

export interface VercelTrafficRoutingOptions {
	/** Vercel bearer token. Never logged or metered. */
	readonly token?: string;
	/** Project id or name used for Rolling Releases and project routes. */
	readonly projectIdOrName: string;
	readonly teamId?: string;
	readonly apiBase?: string;
	readonly fetchImpl?: typeof fetch;
	readonly metering?: MeteringBus;
	/**
	 * Map HoBo backend ids → Vercel deployment ids for Rolling Release canary.
	 * Exactly two backends are required for full RR realization.
	 */
	readonly deploymentIdsByBackend?: Readonly<Record<string, string>>;
	/** Force a realization mode; default auto-detects from the plan shape. */
	readonly mode?: VercelTrafficMode;
}

type Realization =
	| {
			readonly mode: "rolling-release";
			readonly config: RollingReleaseConfig;
			readonly preexisting: boolean;
	  }
	| { readonly mode: "rewrites"; readonly routeIds: readonly string[] };

type AppliedPlan = Realization & {
	readonly plan: RoutingPlan;
	readonly fingerprint: string;
	readonly result: ApplyResult;
	revoked: boolean;
};

interface WrittenConfig {
	readonly config: RollingReleaseConfig;
	readonly echo?: string;
}

interface AdapterState {
	readonly applied: Map<RoutingPlanId, AppliedPlan>;
	writtenConfig?: WrittenConfig;
}

export function createVercelTrafficRouting(
	options: VercelTrafficRoutingOptions,
): VercelTrafficRouting {
	const token = options.token?.trim();
	const project = options.projectIdOrName.trim();
	const base = (options.apiBase ?? "https://api.vercel.com").replace(
		/\/+$/u,
		"",
	);
	const fetchImpl = options.fetchImpl ?? globalThis.fetch;
	const applied = new Map<RoutingPlanId, AppliedPlan>();
	const state: AdapterState = { applied };
	const projectPath = `/v1/projects/${encodeURIComponent(project)}`;

	const request: VercelRequest = async (path, init) => {
		if (!token || !fetchImpl) return { ok: false, status: 0, body: null };
		const url = new URL(`${base}${path}`);
		if (options.teamId?.trim())
			url.searchParams.set("teamId", options.teamId.trim());
		try {
			const response = await fetchImpl(url.toString(), {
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
		provider: "vercel",
		async apply(plan) {
			if (!token) {
				const result = deny(
					plan,
					["credentials"],
					["Vercel API token is required"],
				);
				await meter(options.metering, plan, "deny");
				return result;
			}
			if (!project) {
				const result = deny(
					plan,
					["project"],
					["Vercel project id or name is required"],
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
				const result = deny(
					plan,
					["plan-id-conflict"],
					["planId is already active with different routing content"],
				);
				await meter(options.metering, plan, "deny");
				return result;
			}

			const mode = resolveMode(plan, options.mode);
			if (mode === "rolling-release") {
				return applyRollingRelease(plan, fingerprint, request, options, state);
			}
			if (mode === "rewrites") {
				return applyRewrites(plan, fingerprint, request, options, state);
			}
			const result = deny(
				plan,
				["mode"],
				["plan shape is not a Vercel rolling-release or rewrites realization"],
			);
			await meter(options.metering, plan, "deny");
			return result;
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
			if (current.mode === "rolling-release") {
				const response = await request(
					`/v1/projects/${encodeURIComponent(project)}/rolling-release`,
				);
				if (!response.ok) {
					return parseRoutingStatus(
						cloneAsJson({
							planId,
							active: false,
							realized: "partial",
							notes: [providerFailure("status", response.status)],
						}),
					);
				}
				const releaseState = rollingReleaseState(response.body);
				const active = releaseState === "ACTIVE" || releaseState === "COMPLETE";
				return parseRoutingStatus(
					cloneAsJson({
						planId,
						active,
						realized: !active
							? "none"
							: releaseState === "COMPLETE"
								? current.result.realized
								: "partial",
						notes:
							releaseState === "ACTIVE"
								? ["Vercel rolling release is active"]
								: releaseState === "COMPLETE"
									? current.result.notes
									: ["Vercel rolling release is not active"],
					}),
				);
			}

			const listed = await listRoutes(
				request,
				`${projectPath}/routes`,
				routeOwner(current.plan),
			);
			if (listed.kind !== "routes") {
				return parseRoutingStatus(
					cloneAsJson({
						planId,
						active: false,
						realized: "partial",
						notes: [providerFailure("status", listed.status)],
					}),
				);
			}
			const ids = new Set(current.routeIds);
			const live = listed.routes.filter(
				(route) => ids.has(route.id) && route.owned && route.enabled,
			);
			const active = live.length === current.routeIds.length;
			return parseRoutingStatus(
				cloneAsJson({
					planId,
					active,
					realized: active ? current.result.realized : "partial",
					notes: active
						? current.result.notes
						: ["Vercel project routes do not match the applied plan"],
				}),
			);
		},
		async revoke(planId) {
			if (!token) {
				return parseRevokeResult(
					cloneAsJson({
						ok: false,
						notes: ["Vercel API token is required"],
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

			const refusal =
				current.mode === "rolling-release"
					? await revokeRollingRelease(projectPath, request, current, state)
					: await revokeRewrites(projectPath, request, current);
			if (refusal !== undefined) {
				return parseRevokeResult(cloneAsJson({ ok: false, notes: [refusal] }));
			}
			current.revoked = true;
			return parseRevokeResult(cloneAsJson({ ok: true, notes: [] }));
		},
	};
}

async function revokeRollingRelease(
	projectPath: string,
	request: VercelRequest,
	current: AppliedPlan & { readonly mode: "rolling-release" },
	state: AdapterState,
): Promise<string | undefined> {
	const path = `${projectPath}/rolling-release/config`;
	const read = await request(path);
	const found = read.ok ? rollingReleaseConfig(read.body) : undefined;
	if (found === undefined) return providerFailure("revoke-read", read.status);
	if (found === null) return undefined;
	if (
		current.preexisting ||
		state.writtenConfig?.config !== current.config ||
		!isWritten(found, state.writtenConfig)
	) {
		return "the project's rolling-release configuration is not one HoBo wrote for this plan, so HoBo did not delete it";
	}
	const deleted = await request(path, { method: "DELETE" });
	if (!deleted.ok) return providerFailure("revoke", deleted.status);
	delete state.writtenConfig;
	return undefined;
}

async function revokeRewrites(
	projectPath: string,
	request: VercelRequest,
	current: AppliedPlan & { readonly mode: "rewrites" },
): Promise<string | undefined> {
	const routesPath = `${projectPath}/routes`;
	const inventory = await readRoutes(
		request,
		routesPath,
		routeOwner(current.plan),
	);
	if (inventory.kind === "unreadable")
		return providerFailure("revoke-read", inventory.status);
	if (inventory.kind === "refused") return inventory.note;
	const altered = inventory.routes.find(
		(route) => !route.owned && current.routeIds.includes(route.id),
	);
	if (altered)
		return `route ${altered.id} no longer carries HoBo's mark, so HoBo did not delete it`;
	const routeIds = inventory.routes
		.filter((route) => route.owned)
		.map((route) => route.id);
	if (routeIds.length > 0)
		return deleteRoutes(request, routesPath, routeIds, "revoke");
	return inventory.stagedVersionId === undefined
		? undefined
		: promoteRoutes(request, routesPath, inventory.stagedVersionId, "revoke");
}

async function deleteRoutes(
	request: VercelRequest,
	routesPath: string,
	routeIds: readonly string[],
	operation: string,
): Promise<string | undefined> {
	const deleted = await request(routesPath, {
		method: "DELETE",
		body: JSON.stringify({ routeIds }),
	});
	if (!deleted.ok) return providerFailure(operation, deleted.status);
	const versionId = routeVersionId(deleted.body);
	if (!versionId)
		return "Vercel route deletion did not return a version id to promote";
	return promoteRoutes(request, routesPath, versionId, operation);
}

async function promoteRoutes(
	request: VercelRequest,
	routesPath: string,
	versionId: string,
	operation: string,
): Promise<string | undefined> {
	const promoted = await request(`${routesPath}/versions`, {
		method: "POST",
		body: JSON.stringify({ id: versionId, action: "promote" }),
	});
	return promoted.ok
		? undefined
		: providerFailure(`${operation}-promote`, promoted.status);
}

function isWritten(
	found: JsonObject,
	written: WrittenConfig | undefined,
): boolean {
	return (
		written !== undefined &&
		(sameRollingRelease(found, written.config) ||
			written.echo === canonicalJson(found))
	);
}

async function applyRollingRelease(
	plan: RoutingPlan,
	fingerprint: string,
	request: VercelRequest,
	options: VercelTrafficRoutingOptions,
	state: AdapterState,
): Promise<ApplyResult> {
	const project = options.projectIdOrName.trim();
	const { rule, unmet, canaryBackend, stableBackend } =
		rollingReleaseSupport(plan);
	if (!rule || !canaryBackend || !stableBackend) {
		const result = deny(plan, unmet, [
			"Vercel rolling release requires exactly two static weighted backends",
		]);
		await meter(options.metering, plan, "deny");
		return result;
	}
	const canaryDeployment =
		options.deploymentIdsByBackend?.[canaryBackend.id]?.trim();
	const stableDeployment =
		options.deploymentIdsByBackend?.[stableBackend.id]?.trim();
	if (!canaryDeployment || !stableDeployment) {
		const missing = [
			...(canaryDeployment ? [] : [`deployment:${canaryBackend.id}`]),
			...(stableDeployment ? [] : [`deployment:${stableBackend.id}`]),
		];
		const result = deny(
			plan,
			[...unmet, ...missing],
			[
				"Vercel deployment mappings are required for every rolling-release backend",
			],
		);
		await meter(options.metering, plan, "deny");
		return result;
	}

	const canaryPercent = weightPercent(
		canaryBackend.weight,
		stableBackend.weight,
	);
	const configBody: RollingReleaseConfig = {
		target: "production",
		stages: [
			{ targetPercentage: canaryPercent, requireApproval: false },
			{ targetPercentage: 100, requireApproval: false },
		],
	};
	const configPath = `/v1/projects/${encodeURIComponent(project)}/rolling-release/config`;
	const read = await request(configPath);
	const found = read.ok ? rollingReleaseConfig(read.body) : undefined;
	if (found === undefined) {
		const result = deny(
			plan,
			["provider-api"],
			[providerFailure("apply-read", read.status)],
		);
		await meter(options.metering, plan, "deny");
		return result;
	}
	const written = isWritten(found ?? {}, state.writtenConfig);
	const preexisting = found !== null && !written;
	if (preexisting && !sameRollingRelease(found, configBody)) {
		const result = deny(
			plan,
			["rolling-release-config"],
			[
				"the project already has a rolling-release configuration HoBo did not write; remove it in Vercel first",
			],
		);
		await meter(options.metering, plan, "deny");
		return result;
	}
	if (!preexisting) {
		const previouslyWritten = state.writtenConfig;
		state.writtenConfig = { config: configBody };
		const config = await request(configPath, {
			method: "PATCH",
			body: JSON.stringify(configBody),
		});
		if (!config.ok) {
			if (config.status >= 400 && config.status < 500) {
				if (previouslyWritten) state.writtenConfig = previouslyWritten;
				else delete state.writtenConfig;
			}
			const result = deny(
				plan,
				["provider-api"],
				[providerFailure("apply-config", config.status)],
			);
			await meter(options.metering, plan, "deny");
			return result;
		}
		const echoed = rollingReleaseConfig(config.body);
		if (echoed) {
			state.writtenConfig = {
				config: configBody,
				echo: canonicalJson(echoed),
			};
		}
	}
	const start = await request(
		`/v1/projects/${encodeURIComponent(project)}/rolling-release/start`,
		{
			method: "POST",
			body: JSON.stringify({ canaryDeploymentId: canaryDeployment }),
		},
	);
	if (!start.ok) {
		const result = deny(
			plan,
			["provider-api"],
			[providerFailure("apply-start", start.status)],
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
			? []
			: ["Vercel applied the provider-safe rolling-release subset"],
		["weighted-backends"],
	);
	state.applied.set(plan.planId, {
		mode: "rolling-release",
		plan,
		fingerprint,
		result,
		config: configBody,
		preexisting,
		revoked: false,
	});
	await meter(
		options.metering,
		plan,
		realized === "full" ? "apply" : "degraded",
	);
	return result;
}

async function applyRewrites(
	plan: RoutingPlan,
	fingerprint: string,
	request: VercelRequest,
	options: VercelTrafficRoutingOptions,
	state: AdapterState,
): Promise<ApplyResult> {
	const project = options.projectIdOrName.trim();
	const { routes, unmet, appliedRules, capabilities } = rewriteRoutes(plan);
	if (routes.length === 0) {
		const result = deny(plan, unmet, [
			"Vercel rewrites require path-prefix rules with backend endpoints",
		]);
		await meter(options.metering, plan, "deny");
		return result;
	}

	const routesPath = `/v1/projects/${encodeURIComponent(project)}/routes`;
	const inventory = await readRoutes(request, routesPath, routeOwner(plan));
	if (inventory.kind === "unreadable") {
		const result = deny(
			plan,
			["provider-api"],
			[providerFailure("apply-read", inventory.status)],
		);
		await meter(options.metering, plan, "deny");
		return result;
	}
	if (inventory.kind === "refused") {
		const result = deny(plan, ["staged-routes"], [inventory.note]);
		await meter(options.metering, plan, "deny");
		return result;
	}
	const routeIds = routes.map((route) => route.id);
	const taken = inventory.routes.find(
		(route) => !route.owned && routeIds.includes(route.id),
	);
	if (taken) {
		const result = deny(
			plan,
			["route-ownership"],
			[
				`route ${taken.id} exists without HoBo's mark, so HoBo did not change it`,
			],
		);
		await meter(options.metering, plan, "deny");
		return result;
	}

	const stage = await request(routesPath, {
		method: "PUT",
		body: JSON.stringify({ routes }),
	});
	if (!stage.ok) {
		const result = deny(
			plan,
			["provider-api"],
			[providerFailure("apply-stage", stage.status)],
		);
		await meter(options.metering, plan, "deny");
		return result;
	}
	const versionId = routeVersionId(stage.body);
	if (!versionId) {
		const result = deny(
			plan,
			["provider-api"],
			["Vercel route stage did not return a version id"],
		);
		await meter(options.metering, plan, "deny");
		return result;
	}
	const promoteFailure = await promoteRoutes(
		request,
		routesPath,
		versionId,
		"apply",
	);
	if (promoteFailure !== undefined) {
		const result = deny(plan, ["provider-api"], [promoteFailure]);
		await meter(options.metering, plan, "deny");
		return result;
	}
	const superseded = inventory.routes
		.filter((route) => route.owned && !routeIds.includes(route.id))
		.map((route) => route.id);
	const cleanupFailure =
		superseded.length === 0
			? undefined
			: await deleteRoutes(request, routesPath, superseded, "apply-cleanup");
	if (cleanupFailure !== undefined) unmet.push("superseded-routes");

	const realized = unmet.length === 0 ? "full" : "partial";
	const result = resultFor(
		plan,
		realized,
		appliedRules,
		unmet,
		realized === "full"
			? []
			: [
					"Vercel applied the provider-safe project-routes subset",
					...(cleanupFailure === undefined ? [] : [cleanupFailure]),
				],
		capabilities,
	);
	state.applied.set(plan.planId, {
		mode: "rewrites",
		plan,
		fingerprint,
		result,
		routeIds,
		revoked: false,
	});
	await meter(
		options.metering,
		plan,
		realized === "full" ? "apply" : "degraded",
	);
	return result;
}

function resolveMode(
	plan: RoutingPlan,
	forced: VercelTrafficMode | undefined,
): "rolling-release" | "rewrites" | null {
	if (forced === "rolling-release" || forced === "rewrites") return forced;
	const { rule, canaryBackend, stableBackend } = rollingReleaseSupport(plan);
	if (rule && canaryBackend && stableBackend) return "rolling-release";
	const { routes } = rewriteRoutes(plan);
	if (routes.length > 0) return "rewrites";
	return null;
}

function rollingReleaseSupport(plan: RoutingPlan) {
	const unmet: string[] = [];
	if (plan.intent.rules.length !== 1) unmet.push("multiple-rules");
	const rule = plan.intent.rules[0] ?? null;
	if (!rule) {
		return { rule: null, unmet, canaryBackend: null, stableBackend: null };
	}
	if (rule.weightStrategy !== "static")
		unmet.push(`weightStrategy:${rule.weightStrategy}`);
	if (rule.match?.pathPrefix) unmet.push("rules[0].path-prefix");
	if (rule.match?.headers) unmet.push("rules[0].header-match");
	if (rule.backends.length !== 2) unmet.push("backend-count");
	if (plan.intent.availability) unmet.push("availability-constraints");
	if (plan.intent.resiliency) unmet.push("resiliency");
	if (unmet.length > 0 || rule.backends.length !== 2) {
		return { rule: null, unmet, canaryBackend: null, stableBackend: null };
	}
	// Higher weight is treated as stable; lower (or equal second) is canary.
	const sorted = [...rule.backends].sort(
		(left, right) => (right.weight ?? 1) - (left.weight ?? 1),
	);
	return {
		rule,
		unmet,
		stableBackend: sorted[0] ?? null,
		canaryBackend: sorted[1] ?? null,
	};
}

function rewriteRoutes(plan: RoutingPlan) {
	const unmet: string[] = [];
	const owner = routeOwner(plan);
	const routes: Array<{
		readonly id: string;
		readonly name: string;
		readonly description: string;
		readonly enabled: boolean;
		readonly route: {
			readonly src: string;
			readonly dest: string;
			readonly has?: readonly {
				readonly type: "header";
				readonly key: string;
				readonly value: string;
			}[];
		};
	}> = [];
	let appliedRules = 0;
	let pathCapability = false;
	let headerCapability = false;

	if (plan.intent.availability) unmet.push("availability-constraints");
	if (plan.intent.resiliency) unmet.push("resiliency");

	for (const [index, rule] of plan.intent.rules.entries()) {
		if (rule.weightStrategy !== "static") {
			unmet.push(`rules[${index}].weightStrategy:${rule.weightStrategy}`);
			continue;
		}
		if (!rule.match?.pathPrefix) {
			unmet.push(`rules[${index}].path-prefix`);
			continue;
		}
		if (rule.backends.length !== 1) {
			unmet.push(`rules[${index}].backend-count`);
			continue;
		}
		const backend = rule.backends[0];
		if (!backend?.endpoint) {
			unmet.push(`rules[${index}].endpoint`);
			continue;
		}
		const src = pathToSrc(rule.match.pathPrefix);
		const dest = joinDest(backend.endpoint, rule.match.pathPrefix);
		const has = rule.match.headers
			? Object.entries(rule.match.headers).map(([key, value]) => ({
					type: "header" as const,
					key,
					value,
				}))
			: undefined;
		routes.push({
			id: `${owner.idPrefix}${index}`,
			name: `hobo:${plan.planId}:${index}`,
			description: owner.description,
			enabled: true,
			route: {
				src,
				dest,
				...(has && has.length > 0 ? { has } : undefined),
			},
		});
		appliedRules += 1;
		pathCapability = true;
		if (has && has.length > 0) headerCapability = true;
	}

	const capabilities: TrafficRoutingCapability[] = [];
	if (pathCapability) capabilities.push("path-prefix");
	if (headerCapability) capabilities.push("header-match");
	if (routes.length > 0) capabilities.push("weighted-backends");

	return { routes, unmet: [...new Set(unmet)], appliedRules, capabilities };
}

function weightPercent(
	canaryWeight: number | undefined,
	stableWeight: number | undefined,
): number {
	const canary = canaryWeight ?? 1;
	const stable = stableWeight ?? 1;
	const total = canary + stable;
	if (total <= 0) return 50;
	return Math.max(1, Math.min(99, Math.round((canary / total) * 100)));
}

function pathToSrc(pathPrefix: string): string {
	const base = pathPrefix.endsWith("/") ? pathPrefix.slice(0, -1) : pathPrefix;
	return `${base}/:path*`;
}

function joinDest(endpoint: string, _pathPrefix: string): string {
	const url = new URL(endpoint);
	const basePath = url.pathname.replace(/\/+$/u, "");
	return `${url.origin}${basePath}/:path*`;
}

function rollingReleaseState(body: JsonValue): string | null {
	if (!body || !isJsonObject(body)) return null;
	const rolling = body.rollingRelease;
	return isJsonObject(rolling) && isJsonString(rolling.state)
		? rolling.state
		: null;
}

function routeVersionId(body: JsonValue): string | undefined {
	if (!body || !isJsonObject(body)) return undefined;
	const version = body.version;
	return isJsonObject(version) && isJsonString(version.id)
		? version.id
		: undefined;
}

function deny(
	plan: RoutingPlan,
	unmet: readonly string[],
	notes: readonly string[],
) {
	return resultFor(plan, "none", 0, unmet, notes, []);
}

function resultFor(
	plan: RoutingPlan,
	realized: "full" | "partial" | "none",
	appliedRules: number,
	unmet: readonly string[],
	notes: readonly string[],
	capabilities: readonly TrafficRoutingCapability[],
) {
	return parseApplyResult(
		cloneAsJson({
			planId: plan.planId,
			provider: "vercel",
			realized,
			notes,
			appliedRules,
			...(unmet.length === 0 ? undefined : { unmet: [...new Set(unmet)] }),
			capabilities,
		}),
	);
}

function providerFailure(op: string, status: number): string {
	return `vercel ${op} failed${status > 0 ? ` (HTTP ${status})` : ""}`;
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
				provider: "vercel",
				outcome,
			}),
		);
	} catch {
		// Provider realization remains authoritative when observation delivery fails.
	}
}

function headersObject(headers: HeadersInit | undefined) {
	if (!headers) return {};
	if (headers instanceof Headers) {
		return Object.fromEntries(headers.entries());
	}
	if (Array.isArray(headers)) {
		return Object.fromEntries(headers);
	}
	return { ...headers };
}

export { VERCEL_TRAFFIC_ROUTING_PROFILE } from "./traffic-routing-offerings.js";
