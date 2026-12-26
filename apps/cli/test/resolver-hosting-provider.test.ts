import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create, fromJson } from "@bufbuild/protobuf";
import {
	CLOUDFLARE_WORKERS_PRODUCT_ID,
	cloudflareResolverRegistry,
} from "@hobo/cloud-cloudflare";
import {
	RAILWAY_SERVICE_PRODUCT_ID,
	railwayResolverRegistry,
} from "@hobo/cloud-railway";
import {
	createHostingTransitionCoordinator,
	createHostingTransitionPlan,
	type DeploymentPlan,
	HostingDestinationLiabilitySchema,
	type HostingOperationRequest,
	HostingTransitionAction,
	HostingTransitionPhase,
	type HostingTransitionPlanInput,
	HostingTransitionPlanSchema,
	hashDeploymentPlan,
	hostingAdapterContractDigest,
	type SharedHostingBudgetAuthority,
} from "@hobo/control-plane";
import {
	createBoundedFetchTransport,
	type EventEnvelope,
	type HttpTransport,
	parseApplyResult,
	parseResolveRequest,
	parseResourceLifecycleObservation,
	parseRoutingPlan,
	parseRoutingStatus,
	type ResolveRequest,
	type ResourceResolver,
} from "@hobo/core";
import { repoPath } from "@hobo/repo-root";
import {
	createManualClock,
	createRuntimeLocalEventStore,
} from "@hobo/runtime-local";
import { afterEach, describe, expect, it } from "vitest";
import { createProductionHostingExecution } from "../src/hosting-execution.js";
import { createDurableHostingMutationJournal } from "../src/hosting-mutation-journal.js";
import { isJsonObject, isJsonString, parseJsonValue } from "../src/json.js";
import { prepareHostingProviderDesired } from "../src/provider-hosting-catalog.js";
import {
	createResolverHostingTransitionProvider,
	type HostingResourceLifecycleReader,
} from "../src/resolver-hosting-provider.js";
import { deploymentOwner } from "../src/resolver-iac-provider.js";

type ProviderOptions = Parameters<
	typeof createResolverHostingTransitionProvider
>[0];
const dispose: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	while (dispose.length) await dispose.pop()?.();
});
function recordingRequests(
	registry: ReturnType<typeof cloudflareResolverRegistry>,
	requests: ResolveRequest[],
): ReturnType<typeof cloudflareResolverRegistry> {
	const recording = (resolver: ResourceResolver): ResourceResolver => ({
		...resolver,
		reconcile: (request, transport) => {
			requests.push(request);
			return resolver.reconcile(request, transport);
		},
		delete: (request, transport) => {
			requests.push(request);
			return resolver.delete(request, transport);
		},
	});
	return {
		get: (productId) => {
			const resolver = registry.get(productId);
			return resolver && recording(resolver);
		},
		list: () => registry.list().map(recording),
	};
}

async function recordedIdentity(
	registry: ReturnType<typeof cloudflareResolverRegistry>,
	transport: HttpTransport,
	logicalId: string,
	slot: "service" | "data" = "service",
) {
	const request = parseResolveRequest({
		ref: {
			slot,
			productId: CLOUDFLARE_WORKERS_PRODUCT_ID,
			logicalId,
		},
		desired: {},
		credentialRef: "owner://cloudflare",
	});
	const found = await registry
		.get(CLOUDFLARE_WORKERS_PRODUCT_ID)
		?.read?.(request, transport);
	if (!found) throw new Error(`the Worker ${logicalId} is missing`);
	return { ...request.ref, physicalId: found.physicalId };
}

type WorkerIdentity = Awaited<ReturnType<typeof recordedIdentity>>;

async function fixture(
	options: {
		unsupportedSecond?: boolean;
		serving?: "match" | "wrong-health" | "wrong-route";
		railway?: "same-parent" | "distinct-parent" | "shared";
		nowMs?: () => number;
		verifyRoutingCredentialScope?: () => Promise<void>;
		signal?: AbortSignal;
		plans?: (source: DeploymentPlan, target: DeploymentPlan) => void;
		provider?: Partial<ProviderOptions>;
		database?: boolean;
		irrevocable?: boolean;
	} = {},
) {
	const requests: ResolveRequest[] = [];
	const calls: { method: string; path: string }[] = [];
	const resources = new Set(["old-worker"]);
	if (options.database) resources.add("customer-database");
	const deleted = new Set<string>();
	const route = {
		active: true,
		broken: false,
		reported: undefined as "unknown" | "partial" | undefined,
	};
	const failingDeletes = new Set<string>();
	const applied = new Set<string>();
	const routingCalls: string[] = [];
	let healthArtifact = "";
	let sourceHealthArtifact = "";
	let healthCapability = "";
	const server = createServer((request, response) => {
		const path = request.url ?? "",
			method = request.method ?? "";
		calls.push({ method, path });
		if (method === "GET" && path.startsWith("/native/")) {
			const physicalId = decodeURIComponent(path.slice("/native/".length));
			const nativeId = physicalId.slice(physicalId.lastIndexOf("/") + 1);
			response.end(
				JSON.stringify({
					tenantId: "tenant",
					providerId: "cloudflare",
					providerAccountId: "account",
					productId: CLOUDFLARE_WORKERS_PRODUCT_ID,
					resourceId: nativeId,
					physicalId,
					operationId: request.headers["x-operation"],
					status: resources.has(nativeId)
						? "ready"
						: deleted.has(nativeId)
							? "absent"
							: "unknown",
					operationTerminal: resources.has(nativeId) || deleted.has(nativeId),
					observedAtMs: options.nowMs?.() ?? 1000,
					evidenceRef: `native:${nativeId}`,
					artifactDigest: `sha256:${createHash("sha256")
						.update(
							{ "old-worker": "old", "customer-database": "database" }[
								nativeId
							] ?? "new",
						)
						.digest("hex")}`,
					servingEndpoint:
						nativeId === "old-worker"
							? "https://old.fixture.test/"
							: "https://native.fixture.test/",
					settledMicros: 0,
				}),
			);
			return;
		}
		if (method === "GET" && (path === "/health" || path === "/source-health")) {
			response.end(
				JSON.stringify({
					healthy: true,
					tenantId: "tenant",
					artifactDigest:
						path === "/health" ? healthArtifact : sourceHealthArtifact,
					healthyBackends: 2,
					jurisdiction: "US",
					capabilityDigest: healthCapability,
				}),
			);
			return;
		}
		const parts = path.split("/"),
			name = decodeURIComponent(parts[parts.indexOf("scripts") + 1] ?? "");
		if (method === "GET" && path.endsWith("/settings")) {
			response.writeHead(resources.has(name) ? 200 : 404, {
				"content-type": "application/json",
			});
			response.end(
				JSON.stringify(
					resources.has(name)
						? { success: true, result: { id: name } }
						: {
								success: false,
								errors: [{ code: 10007, message: "not found" }],
							},
				),
			);
			return;
		}
		if (method === "PUT") {
			resources.add(name);
			response.end(JSON.stringify({ success: true, result: { id: name } }));
			return;
		}
		if (method === "DELETE" && failingDeletes.has(name)) {
			response.destroy();
			return;
		}
		if (method === "DELETE") {
			resources.delete(name);
			deleted.add(name);
			response.end(JSON.stringify({ success: true, result: {} }));
			return;
		}
		response.writeHead(404);
		response.end();
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	dispose.push(
		() =>
			new Promise<void>((resolve, reject) =>
				server.close((error) => (error ? reject(error) : resolve())),
			),
	);
	const address = server.address();
	if (!address || isJsonString(address))
		throw new Error("missing fixture address");
	const bounded = createBoundedFetchTransport({ fetchImpl: globalThis.fetch });
	const transport: HttpTransport = (request) =>
		bounded({
			...request,
			url: `http://127.0.0.1:${address.port}${new URL(request.url).pathname}`,
		});
	const dataDir = mkdtempSync(join(tmpdir(), "resolver-hosting-"));
	dispose.push(() => rmSync(dataDir, { recursive: true, force: true }));
	const store = createRuntimeLocalEventStore({
		dataDir,
		clock: createManualClock(),
	});
	dispose.push(() => store.close());
	const context = {
		tenantId: "tenant",
		actor: { kind: "service", id: "worker" } as const,
		fenceToken: 1n,
	};
	const journal = createDurableHostingMutationJournal({
		...context,
		store,
		nowMs: () => 1000,
	});
	const cloudflare = cloudflareResolverRegistry({
		accountId: "account",
		resolveCredential: async () => "fixture-token",
	});
	const identityOf = (name: string) =>
		recordedIdentity(cloudflare, transport, name);
	const sourceIdentity = await identityOf("old-worker");
	const databaseIdentity = options.database
		? await recordedIdentity(cloudflare, transport, "customer-database", "data")
		: undefined;
	calls.length = 0;
	const source: DeploymentPlan = {
		schema: "hobo.deployment-plan/v1",
		objective: "min-cost",
		dependencyOrder: ["app"],
		resources: [
			{
				name: "app",
				provider: "cloudflare",
				port: "compute",
				productId: CLOUDFLARE_WORKERS_PRODUCT_ID,
				deps: [],
				realizationParameters: {
					script: "export default {fetch(){return new Response('old')}}",
				},
			},
		],
	};
	const target: DeploymentPlan = structuredClone(source);
	target.resources[0].realizationParameters = {
		script: "export default {fetch(){return new Response('new')}}",
	};
	if (options.unsupportedSecond) {
		target.resources.push({ ...target.resources[0], name: "unsupported" });
		target.dependencyOrder.push("unsupported");
	}
	if (options.railway) {
		source.resources[0] = {
			...source.resources[0],
			provider: "railway",
			productId: RAILWAY_SERVICE_PRODUCT_ID,
			realizationParameters: {
				serviceId: "service-old",
				deploymentId: "deployment-old",
			},
		};
		target.resources[0] = {
			...target.resources[0],
			provider: "railway",
			productId: RAILWAY_SERVICE_PRODUCT_ID,
			realizationParameters:
				options.railway === "shared"
					? { serviceId: "service-old", deploymentId: "deployment-old" }
					: {
							serviceId:
								options.railway === "same-parent"
									? "service-old"
									: "service-new",
							commitSha: "b".repeat(40),
						},
		};
	}
	if (options.database)
		for (const plan of [source, target]) {
			plan.resources.push({
				...plan.resources[0],
				name: "database",
				port: "data",
				realizationParameters: { script: "export default {}" },
			});
			plan.dependencyOrder.unshift("database");
		}
	options.plans?.(source, target);
	const sourceHash = hashDeploymentPlan(source),
		targetHash = hashDeploymentPlan(target);
	const blueprint = fromJson(
		HostingTransitionPlanSchema,
		JSON.parse(
			readFileSync(
				repoPath(
					import.meta.url,
					"packages/internal/core/control-plane/contracts/hosting-transition-fixtures/valid-plan.json",
				),
				"utf8",
			),
		),
	);
	const plan = create(HostingTransitionPlanSchema, {
		...blueprint,
		sourcePlanId: sourceHash,
		targetPlanId: targetHash,
		deploymentId: "deploy",
		sourceIncarnationId: "prior-creation",
		planDigest: "",
	});
	if (!plan.commitment?.evidence) throw new Error("fixture evidence missing");
	plan.commitment.allocations[0].resourceName = "app";
	plan.commitment.allocations[0].quoteId = "funded";
	plan.commitment.allocations[0].providerCharges.push({
		$typeName: "hobo.cloud.hosting.HostingProviderCharge",
		providerAccountId: "account",
		expectedMicros: 2,
		reservedMicros: 5,
	});
	plan.commitment.evidence.quotes = [
		{
			...plan.commitment.evidence.quotes[0],
			id: "funded",
			resourceName: "app",
			providerId: "cloudflare",
			providerAccountId: "account",
		},
	];
	if (options.database) {
		plan.commitment.allocations.push({
			...plan.commitment.allocations[0],
			resourceName: "database",
			quoteId: "funded-database",
			expectedMicros: 0,
			reservedMicros: 0,
			providerCharges: [],
		});
		plan.commitment.evidence.quotes.push({
			...plan.commitment.evidence.quotes[0],
			id: "funded-database",
			resourceName: "database",
		});
	}
	healthArtifact = targetHash;
	sourceHealthArtifact = sourceHash;
	healthCapability = plan.constraints?.requiredCapabilityDigest ?? "";
	const routePlan = (name: string, endpoint: string) => {
		const backends = [{ id: `backend-${name}`, service: "app", endpoint }];
		return parseRoutingPlan({
			planId: `route:${name}`,
			createdAt: "2026-10-30T00:00:00Z",
			backends,
			intent: {
				service: "app",
				tenantId: "tenant",
				rules: [{ backends, weightStrategy: "static" }],
			},
		});
	};
	const sourceRoute = routePlan("source", "https://old.fixture.test/");
	const targetRoute = routePlan(
		"target",
		options.serving === "wrong-route"
			? "https://foreign.fixture.test/"
			: "https://native.fixture.test/",
	);
	const nativeLiability = create(HostingDestinationLiabilitySchema, {
		resourceName: "app",
		providerId: "cloudflare",
		providerAccountId: "account",
		artifactDigest: `sha256:${createHash("sha256").update("new").digest("hex")}`,
		mode: "provider-funded-zero",
		evidenceRef: "provider-funded-entitlement:fixture",
	});
	const nativeSourceLiability = create(HostingDestinationLiabilitySchema, {
		...nativeLiability,
		artifactDigest: `sha256:${createHash("sha256").update("old").digest("hex")}`,
		evidenceRef: "provider-funded-entitlement:source-fixture",
	});
	plan.sourceLiabilities = [structuredClone(nativeSourceLiability)];
	plan.destinationLiabilities = [structuredClone(nativeLiability)];
	if (options.unsupportedSecond)
		plan.destinationLiabilities.push({
			...nativeLiability,
			resourceName: "unsupported",
		});
	const databaseDigest = `sha256:${createHash("sha256")
		.update(source.resources.length ? "database" : "new")
		.digest("hex")}`;
	const databaseLiability = (artifactId: string) =>
		create(HostingDestinationLiabilitySchema, {
			...nativeLiability,
			resourceName: "database",
			artifactDigest: databaseDigest,
			evidenceRef: `provider-funded-entitlement:database:${artifactId}`,
		});
	if (options.database) {
		plan.sourceLiabilities.push(databaseLiability(sourceHash));
		plan.destinationLiabilities.push(databaseLiability(targetHash));
	}
	if (!source.resources.length) {
		plan.sourceLiabilities = [];
		plan.sourceIncarnationId = "";
	}
	const pinned = new Map<string, WorkerIdentity>();
	if (databaseIdentity) pinned.set("database", databaseIdentity);
	const nativeLiabilityState = { finalized: true };
	const defaults: ProviderOptions = {
		store,
		context,
		mutationJournal: journal,
		artifacts: new Map([
			[sourceHash, source],
			[targetHash, target],
		]),
		resourceArtifacts: new Map([
			[
				sourceHash,
				new Map([
					["app", `sha256:${createHash("sha256").update("old").digest("hex")}`],
					["database", databaseDigest],
				]),
			],
			[
				targetHash,
				new Map([
					["app", `sha256:${createHash("sha256").update("new").digest("hex")}`],
					["database", databaseDigest],
				]),
			],
		]),
		resourceIdentities: new Map([
			[sourceHash, new Map([["app", sourceIdentity], ...pinned])],
			[targetHash, pinned],
		]),
		providers: new Map([
			[
				target.resources[0].provider,
				{
					prepareDesired: (input) =>
						prepareHostingProviderDesired("cloudflare", input),
					registry: options.railway
						? railwayResolverRegistry({
								projectId: "11111111-1111-1111-1111-111111111111",
								environmentId: "22222222-2222-2222-2222-222222222222",
								resolveCredential: async () => "fixture-token",
							})
						: recordingRequests(cloudflare, requests),
					transport,
					credentialRef: "env://cloudflare",
					providerAccountId: "account",
					verifyCredentialScope: async () => {},
					...(options.serving
						? {
								observeLifecycle: async (
									input: Parameters<HostingResourceLifecycleReader>[0],
								) => {
									const response = await input.transport({
										method: "GET",
										url: `https://api.cloudflare.com/native/${encodeURIComponent(input.physicalId ?? input.resourceId)}`,
										headers: {
											"x-operation": input.request.operation.operationId,
										},
										timeoutMs: 1000,
										maxResponseBytes: 65_536,
									});
									return parseResourceLifecycleObservation(
										parseJsonValue(response.body),
										input.context,
									);
								},
							}
						: undefined),
					observeOperatingLiability: async (input) => ({
						liability:
							input.node.name === "database"
								? databaseLiability(input.artifactId)
								: structuredClone(
										input.artifactId === sourceHash
											? nativeSourceLiability
											: nativeLiability,
									),
						finalized: nativeLiabilityState.finalized,
					}),
				},
			],
		]),
		routing: options.serving
			? new Map([
					[
						"deploy",
						{
							providerAccountId: "account",
							credentialRef: "env://cloudflare",
							verifyCredentialScope:
								options.verifyRoutingCredentialScope ?? (async () => {}),
							source: sourceRoute,
							target: targetRoute,
							port: {
								provider: "cloudflare" as const,
								...(options.irrevocable
									? undefined
									: {
											revoke: async (planId: typeof targetRoute.planId) => {
												routingCalls.push(`revoke:${planId}`);
												route.active = false;
												return { ok: true, notes: [] };
											},
										}),
								apply: async (route: typeof targetRoute) => {
									routingCalls.push(route.planId);
									applied.add(route.planId);
									return parseApplyResult({
										appliedRules: 1,
										planId: route.planId,
										provider: "cloudflare",
										realized: "full",
										notes: [],
									});
								},
								status: async (planId: typeof targetRoute.planId) => {
									if (route.broken) throw new Error("route status timed out");
									if (
										route.reported === "unknown" ||
										(options.plans === nothingBefore && !applied.has(planId))
									)
										return null;
									return parseRoutingStatus({
										planId,
										active: route.active && !route.reported,
										realized:
											route.reported ?? (route.active ? "full" : "none"),
										notes: [],
									});
								},
							},
						},
					],
				])
			: new Map(),
		health: options.serving
			? new Map([
					[
						targetHash,
						{
							url:
								options.serving === "wrong-health"
									? "https://foreign.fixture.test/health"
									: "https://native.fixture.test/health",
							transport,
						},
					],
					[
						sourceHash,
						{ url: "https://old.fixture.test/source-health", transport },
					],
				])
			: new Map(),
		billing: { observe: async () => [] },
		nowMs: options.nowMs ?? (() => 1000),
		...options.provider,
	};
	const provider = createResolverHostingTransitionProvider(defaults);
	const request: HostingOperationRequest = {
		plan,
		operation: {
			operationId: "prepare",
			operationDigest: `sha256:${"b".repeat(64)}`,
			action: HostingTransitionAction.PREPARE,
			startedAtMs: 1000,
			deadlineAtMs: 10_000,
			observationAttempts: 0,
			nextObservationAtMs: 1000,
			mutationDispatched: true,
			$typeName: "hobo.cloud.hosting.HostingTransitionOperation",
		},
		reservationId: "funded",
		fenceToken: 1n,
		signal: options.signal ?? new AbortController().signal,
	};
	return {
		provider,
		defaults,
		request,
		requests,
		databaseIdentity,
		createdIdentities: () =>
			Promise.all(
				[...resources]
					.filter((name) => name.startsWith("hobo-"))
					.map(identityOf),
			),
		calls,
		resources,
		store,
		nativeLiability,
		nativeSourceLiability,
		nativeLiabilityState,
		routingCalls,
		route,
		failingDeletes,
		removeAtProvider: (name: string) => {
			resources.delete(name);
			deleted.add(name);
		},
		reappearAtProvider: (name: string) => {
			resources.add(name);
			deleted.delete(name);
		},
		deletions: () =>
			calls
				.filter((call) => call.method === "DELETE")
				.map((call) => call.path.split("/").at(-1)),
		run: (action: HostingTransitionAction) => {
			request.operation.action = action;
			return provider.execute(request);
		},
	};
}
function budgetAuthority() {
	const rows = new Map<
		string,
		Awaited<ReturnType<SharedHostingBudgetAuthority["lookup"]>>
	>();
	const row = (id: string) =>
		rows.get(id) ?? { status: "missing" as const, reservedMicros: 0 };
	const authority: SharedHostingBudgetAuthority = {
		persistence: "durable-cas",
		reserve: async ({ reservationId, planHash, commitment }) => {
			rows.set(reservationId, {
				status: "held",
				reservedMicros: commitment.reservedMicros,
				commitmentHash: commitment.commitmentHash,
				financialPlanHash: planHash,
			});
			return { ok: true, reservationId };
		},
		lookup: async ({ reservationId }) => row(reservationId),
		claimExecution: async ({ reservationId, executionDigest }) => {
			rows.set(reservationId, { ...row(reservationId), executionDigest });
			return { ok: true };
		},
		uncertain: async ({ reservationId }) => {
			rows.set(reservationId, { ...row(reservationId), status: "uncertain" });
		},
		settle: async ({ reservationId, settledMicros }) => {
			rows.set(reservationId, {
				...row(reservationId),
				status: "settled",
				settledMicros,
			});
			return { ok: true };
		},
	};
	return { authority, row };
}
const nothingBefore = (source: DeploymentPlan) => {
	source.resources = [];
	source.dependencyOrder = [];
};
async function supervised(
	fx: Awaited<ReturnType<typeof fixture>>,
	minimumHealthyBackends = 2,
) {
	const budget = budgetAuthority();
	const execution = {
		store: fx.store,
		budget: budget.authority,
		provider: fx.provider,
		context: fx.defaults.context,
		nowMs: fx.defaults.nowMs,
		authorize: async () => ({ allowed: true }),
	};
	const coordinator = createHostingTransitionCoordinator(execution);
	const approve = (input: HostingTransitionPlanInput) =>
		createHostingTransitionPlan({
			...input,
			planDigest: "",
			adapterContractDigest: hostingAdapterContractDigest(fx.provider),
		});
	const commitment = structuredClone(fx.request.plan.commitment);
	for (const allocation of commitment?.allocations ?? []) {
		allocation.providerAccountId = "account";
		allocation.providerCharges = allocation.providerCharges.filter(
			(charge) => charge.providerAccountId === "account",
		);
	}
	const move = approve({
		...fx.request.plan,
		commitment,
		constraints: fx.request.plan.constraints && {
			...fx.request.plan.constraints,
			minimumHealthyBackends,
		},
		operationTimeoutMs: 10_000,
	});
	const install = async (plan = move) => {
		await coordinator.propose(plan);
		await coordinator.reserve(plan.transitionId);
		return coordinator.dispatch(plan.transitionId);
	};
	const retirementOf = (plan: typeof move) =>
		approve({
			...plan,
			transitionId: "retirement",
			intent: "decommission",
			sourcePlanId: plan.targetPlanId,
			sourceIncarnationId: plan.transitionId,
			targetPlanId: "retired",
			sourceLiabilities: plan.destinationLiabilities,
			destinationLiabilities: [],
			constraints: plan.constraints && {
				...plan.constraints,
				minimumHealthyBackends: 0,
			},
		});
	const controller = (retirement?: typeof move) =>
		createProductionHostingExecution({
			...execution,
			templates: new Map([["deploy", move]]),
			decommissionTemplates: new Map(
				retirement ? [["deploy", retirement]] : [],
			),
		});
	const down = async (retirement?: typeof move) => {
		if (retirement) await coordinator.propose(retirement);
		return controller(retirement).execution.down({
			deploymentId: "deploy",
			session: {
				tenant: "tenant",
				principal: fx.defaults.context.actor,
				token: "",
				issuedAt: "",
			},
			bindle: { schema: "hobo.manifest/v1", resources: {} },
		});
	};
	return {
		move,
		approve,
		propose: coordinator.propose,
		install,
		shift: async () => {
			await coordinator.observe(move.transitionId);
			const state = await coordinator.dispatch(move.transitionId);
			expect(state.operation).toMatchObject({
				action: HostingTransitionAction.SHIFT,
				mutationDispatched: true,
			});
		},
		retirementOf,
		resume: () => controller().resume(move.transitionId),
		down,
		budget,
	};
}
const bill = (
	request: HostingOperationRequest,
	{ logicalId, physicalId }: WorkerIdentity,
	settledMicros: number,
	usageFinal = true,
) =>
	parseResourceLifecycleObservation(
		{
			tenantId: "tenant",
			operationId: request.operation.operationId,
			providerId: "cloudflare",
			providerAccountId: "account",
			productId: CLOUDFLARE_WORKERS_PRODUCT_ID,
			resourceId: logicalId,
			physicalId,
			status: "unknown",
			observedAtMs: 1000,
			evidenceRef: `bill:${physicalId}`,
			usageFinal,
			settledMicros,
			usageEvidenceRef: `invoice:${physicalId}`,
		},
		{
			tenantId: "tenant",
			operationId: request.operation.operationId,
			providerId: "cloudflare",
			providerAccountId: "account",
			productId: CLOUDFLARE_WORKERS_PRODUCT_ID,
			resourceId: logicalId,
			nowMs: 1000,
			maxAgeMs: 1000,
		},
	);
describe("production resolver hosting execution", () => {
	it("refuses Railway in-place rollout before financial admission or native effects", async () => {
		const fx = await fixture({ railway: "same-parent" });
		expect(() =>
			fx.provider.requiresSourceLiabilityProofFor?.(fx.request.plan),
		).toThrow("distinct service parent");
		await expect(fx.provider.execute(fx.request)).rejects.toThrow(
			"distinct service parent",
		);
		expect(fx.calls).toEqual([]);
	});
	it("permits a distinct Railway staging service or an unchanged pinned shared service", async () => {
		for (const railway of ["distinct-parent", "shared"] as const) {
			const fx = await fixture({ railway });
			expect(
				fx.provider.requiresSourceLiabilityProofFor?.(fx.request.plan),
			).toBe(true);
			expect(fx.calls).toEqual([]);
		}
	});

	it("checks native serving endpoint, exact Station backend and real HTTP health before SHIFT", async () => {
		const fx = await fixture({ serving: "match" });
		await fx.provider.execute(fx.request);
		fx.request.operation.action = HostingTransitionAction.SHIFT;
		await fx.provider.execute(fx.request);
		expect(fx.routingCalls).toEqual(["route:target"]);
		expect(fx.calls.some((row) => row.path === "/health")).toBe(true);
	});
	it.each([HostingTransitionAction.SHIFT, HostingTransitionAction.RESTORE])(
		"refuses routing action %s when credential verification exhausts its deadline",
		async (action) => {
			let nowMs = 1000;
			const deadlineMs = 60_000;
			const fx = await fixture({
				serving: "match",
				nowMs: () => nowMs,
				verifyRoutingCredentialScope: async () => {
					nowMs = deadlineMs;
				},
			});
			fx.request.operation.deadlineAtMs = deadlineMs;
			await fx.provider.execute(fx.request);
			fx.request.operation.action = action;
			await expect(fx.provider.execute(fx.request)).rejects.toThrow(
				"expired before routing I/O",
			);
			expect(fx.routingCalls).toEqual([]);
			expect(fx.calls.filter((call) => call.method === "DELETE")).toEqual([]);
		},
	);
	it.each([HostingTransitionAction.SHIFT, HostingTransitionAction.RESTORE])(
		"refuses routing action %s when aborted during credential verification",
		async (action) => {
			const controller = new AbortController();
			const fx = await fixture({
				serving: "match",
				signal: controller.signal,
				verifyRoutingCredentialScope: async () => {
					controller.abort();
				},
			});
			await fx.provider.execute(fx.request);
			fx.request.operation.action = action;
			await expect(fx.provider.execute(fx.request)).rejects.toThrow(
				"expired before routing I/O",
			);
			expect(fx.routingCalls).toEqual([]);
			expect(fx.calls.filter((call) => call.method === "DELETE")).toEqual([]);
		},
	);
	it("cannot authorize SHIFT with an unrelated healthy URL or a backend absent from native readback", async () => {
		for (const serving of ["wrong-health", "wrong-route"] as const) {
			const fx = await fixture({ serving });
			await fx.provider.execute(fx.request);
			fx.request.operation.action = HostingTransitionAction.SHIFT;
			await expect(fx.provider.execute(fx.request)).rejects.toThrow(
				serving === "wrong-health"
					? "health probe does not belong"
					: "independently observed native serving endpoint",
			);
			expect(fx.routingCalls).toEqual([]);
			expect(fx.calls.some((row) => row.path === "/health")).toBe(false);
		}
	});

	it("refuses unsupported state transfer before creating an empty replacement database", async () => {
		const fx = await fixture();
		if (!fx.request.plan.constraints) throw new Error("missing constraints");
		fx.request.plan.constraints.movementClass = "single-writer";
		await expect(fx.provider.execute(fx.request)).rejects.toThrow(
			"checkpoint and write-fence",
		);
		expect(fx.calls).toEqual([]);
	});
	it("refuses a corrupted durable resource identity before repeating any provider effect", async () => {
		const fx = await fixture();
		await fx.provider.execute(fx.request);
		let located: EventEnvelope | undefined;
		for await (const row of fx.store.readAll())
			if (row.event.type === "hosting.ResourceLocated") located = row.event;
		if (!located || !isJsonObject(located.data))
			throw new Error("missing native receipt");
		await fx.store.commit({
			streamId: located.streamId,
			append: {
				tenant: "tenant",
				actor: { kind: "service", id: "worker" },
				fenceToken: 1n,
				expectedSeq: located.seq,
			},
			events: [
				{
					type: "hosting.ResourceLocated",
					data: { ...located.data, providerAccountId: "foreign-account" },
				},
			],
		});
		const before = fx.calls.length;
		await expect(fx.provider.execute(fx.request)).rejects.toThrow(
			"another resource, account or incarnation",
		);
		expect(fx.calls).toHaveLength(before);
	});
	it("uses different native target names for identical content across deployments and later lifetimes", async () => {
		const fx = await fixture();
		await fx.provider.execute(fx.request);
		fx.request.plan.deploymentId = "another-deployment";
		await fx.provider.execute(fx.request);
		fx.request.plan.transitionId = "another-lifetime";
		await fx.provider.execute(fx.request);
		const targets = fx.calls
			.filter((row) => row.method === "PUT")
			.map((row) => row.path);
		expect(targets).toHaveLength(3);
		expect(new Set(targets).size).toBe(3);
	});
	it("refuses an existing unbounded source before the replacement can spend", async () => {
		const fx = await fixture();
		fx.nativeSourceLiability.mode = "estimated-quota";
		await expect(fx.provider.execute(fx.request)).rejects.toThrow(
			"native destination liability",
		);
		expect(fx.calls).toEqual([]);
	});
	it("requires an independently observed enforceable destination bound before any native mutation", async () => {
		const fx = await fixture();
		fx.nativeLiability.mode = "estimated-quota";
		await expect(fx.provider.execute(fx.request)).rejects.toThrow(
			"native destination liability",
		);
		expect(fx.calls).toEqual([]);
	});
	it("refuses a native bound for a different account or artifact rather than echoing the approved plan", async () => {
		for (const field of [
			"providerAccountId",
			"artifactDigest",
			"evidenceRef",
		] as const) {
			const fx = await fixture();
			fx.nativeLiability[field] = "foreign";
			await expect(fx.provider.execute(fx.request)).rejects.toThrow(
				"native destination liability",
			);
			expect(fx.calls).toEqual([]);
		}
	});
	it("preflights the complete plan before a later unsupported resource can leave a paid partial deployment", async () => {
		const fx = await fixture({ unsupportedSecond: true });
		await expect(fx.provider.execute(fx.request)).rejects.toThrow();
		expect(fx.calls).toEqual([]);
	});

	it("executes the shipped Cloudflare resolver through real HTTP using a separate target generation", async () => {
		const fx = await fixture();
		await fx.provider.execute(fx.request);
		expect(fx.calls.some((row) => row.method === "PUT")).toBe(true);
		expect(
			fx.calls.some(
				(row) => row.method === "PUT" && row.path.includes("/old-worker"),
			),
		).toBe(false);
		expect(fx.resources.has("old-worker")).toBe(true);
		const records = [];
		for await (const row of fx.store.readAll()) records.push(row.event);
		expect(records.some((row) => row.type === "hosting.ResourceLocated")).toBe(
			true,
		);
		expect(JSON.stringify(records)).not.toContain("fixture-token");
	});
	it("refuses a mismatched funded provider account before any network call", async () => {
		const fx = await fixture();
		if (!fx.request.plan.commitment?.evidence)
			throw new Error("missing fixture");
		fx.request.plan.commitment.evidence.quotes[0].providerAccountId =
			"other-account";
		await expect(fx.provider.execute(fx.request)).rejects.toThrow(
			"funded quote",
		);
		expect(fx.calls).toEqual([]);
	});
	it("refuses expired and foreign operations before provider I/O", async () => {
		const fx = await fixture();
		fx.request.operation.deadlineAtMs = 999;
		await expect(fx.provider.execute(fx.request)).rejects.toThrow("expired");
		expect(fx.calls).toEqual([]);
		fx.request.plan.tenantId = "foreign";
		await expect(fx.provider.execute(fx.request)).rejects.toThrow(
			"another tenant",
		);
	});
	it("never treats a create acknowledgement as healthy application evidence", async () => {
		const fx = await fixture();
		await fx.provider.execute(fx.request);
		const observed = await fx.provider.observe(fx.request);
		expect(observed.ready).toBe(false);
		expect(observed.outcome).toBe("pending");
		expect(fx.calls.filter((row) => row.method === "PUT")).toHaveLength(1);
	});

	it("restores the source and deletes only the replacement", async () => {
		const fx = await fixture({ serving: "match" });
		await fx.provider.execute(fx.request);
		const [replacement] = [...fx.resources].filter(
			(name) => name !== "old-worker",
		);
		await fx.run(HostingTransitionAction.SHIFT);
		await fx.run(HostingTransitionAction.RESTORE);
		expect(fx.routingCalls).toEqual(["route:target", "route:source"]);
		expect(fx.deletions()).toEqual([replacement]);
		expect([...fx.resources]).toEqual(["old-worker"]);
		expect(await fx.provider.observe(fx.request)).toMatchObject({
			ready: true,
			targetRetired: true,
		});
	});

	it("owns the replacement by its generated name and the source by its pinned id", async () => {
		const fx = await fixture({ serving: "match" });
		await fx.provider.execute(fx.request);
		await fx.run(HostingTransitionAction.SHIFT);
		await fx.run(HostingTransitionAction.RETIRE);

		const [created, retired] = [fx.requests.at(0), fx.requests.at(-1)];
		expect(created?.owner).toBe(deploymentOwner("tenant", "deploy"));
		expect(created?.ref.logicalId).toMatch(/^hobo-[a-f0-9]{26}$/u);
		expect(created?.imports).toEqual([created?.ref.logicalId]);
		expect(retired).not.toHaveProperty("imports");
		expect(retired).not.toHaveProperty("owner");
		expect(retired?.ref.physicalId).toMatch(/^(?:account\/)?old-worker$/u);
	});

	it("retires the source only after the replacement serves", async () => {
		const fx = await fixture({ serving: "match" });
		await fx.provider.execute(fx.request);
		await fx.run(HostingTransitionAction.SHIFT);
		expect(await fx.provider.observe(fx.request)).toMatchObject({
			ready: true,
			sourceRetired: false,
		});
		await fx.run(HostingTransitionAction.RETIRE);
		expect(fx.deletions()).toEqual(["old-worker"]);
		expect(await fx.provider.observe(fx.request)).toMatchObject({
			ready: true,
			sourceRetired: true,
			targetRetired: false,
		});
	});

	it("deletes nothing while the restored route is unconfirmed", async () => {
		const fx = await fixture({ serving: "match" });
		await fx.provider.execute(fx.request);
		await fx.run(HostingTransitionAction.SHIFT);
		fx.route.active = false;
		await expect(fx.run(HostingTransitionAction.RESTORE)).rejects.toThrow(
			"restoration remains unconfirmed",
		);
		expect(fx.deletions()).toEqual([]);
	});

	it("deletes a stateful resource only when its retention policy names it", async () => {
		const stateful = {
			serving: "match",
			plans: (...plans: DeploymentPlan[]) => {
				for (const plan of plans) plan.resources[0].port = "data";
			},
		} as const;
		const kept = await fixture(stateful);
		await kept.provider.execute(kept.request);
		await expect(kept.run(HostingTransitionAction.RETIRE)).rejects.toThrow(
			"retention policy approval",
		);
		expect(kept.deletions()).toEqual([]);

		const approved = await fixture({
			...stateful,
			provider: {
				destructiveResourceApprovals: new Map([["deploy", new Set(["app"])]]),
			},
		});
		await approved.provider.execute(approved.request);
		await approved.run(HostingTransitionAction.RETIRE);
		expect(approved.deletions()).toEqual(["old-worker"]);
	});

	it("leaves a resource both plans share in place", async () => {
		const fx = await fixture({
			serving: "match",
			plans: (source, target) => {
				target.resources[0].realizationParameters =
					source.resources[0].realizationParameters;
				target.objective = "min-latency";
			},
		});
		await fx.provider.execute(fx.request);
		await fx.run(HostingTransitionAction.RETIRE);
		expect(
			fx.calls.filter((call) => ["PUT", "DELETE"].includes(call.method)),
		).toEqual([]);
	});

	it("deletes what the deployment created, keeps a pinned resource and bills only the first", async () => {
		const created: WorkerIdentity[] = [];
		const kept: WorkerIdentity[] = [];
		const fx = await fixture({
			serving: "match",
			database: true,
			provider: {
				destructiveResourceApprovals: new Map([
					["deploy", new Set(["database"])],
				]),
				billing: {
					observe: async (request) => [
						...created.map((worker) => bill(request, worker, 3)),
						...kept.map((worker) => bill(request, worker, 99, false)),
					],
				},
			},
		});
		const host = await supervised(fx);
		await host.install();
		created.push(...(await fx.createdIdentities()));
		expect(created).toHaveLength(1);
		if (!fx.databaseIdentity) throw new Error("missing pinned database");
		kept.push(fx.databaseIdentity);
		const retirement = host.retirementOf(host.move);
		expect(await host.down(retirement)).toMatchObject({
			status: "needs-human",
			unverifiedResources: ["route:target"],
		});
		fx.route.active = false;
		const down = await host.down(retirement);
		expect(fx.deletions()).toEqual(created.map((worker) => worker.logicalId));
		expect(fx.resources.has("customer-database")).toBe(true);
		expect(down).toMatchObject({
			status: "destroyed",
			progress: [
				{ type: "hosting.DecommissionObserved" },
				{ type: "resource.Kept", resourceId: "database" },
			],
		});
		expect(host.budget.row("hosting:tenant:retirement")).toMatchObject({
			status: "settled",
			settledMicros: 3,
		});
		expect(await host.down(retirement)).toEqual(down);
		expect(fx.deletions()).toEqual(created.map((worker) => worker.logicalId));
	});

	it("never calls a deployment destroyed when its application was there before", async () => {
		const fx = await fixture({
			serving: "match",
			plans: (source, target) => {
				target.resources = source.resources;
				target.objective = "min-latency";
			},
		});
		const { sourcePlanId, targetPlanId } = fx.request.plan;
		const pinned = fx.defaults.resourceIdentities?.get(sourcePlanId);
		if (!pinned) throw new Error("fixture inventory missing");
		const host = await supervised({
			...fx,
			provider: createResolverHostingTransitionProvider({
				...fx.defaults,
				resourceIdentities: new Map([
					[sourcePlanId, pinned],
					[targetPlanId, pinned],
				]),
			}),
		});
		await host.install();
		expect(await host.down(host.retirementOf(host.move))).toMatchObject({
			status: "needs-human",
			progress: [
				{},
				{
					type: "resource.Kept",
					resourceId: "app",
					detail: expect.stringContaining("delete it at its provider"),
				},
			],
		});
		expect(host.budget.row("hosting:tenant:retirement").status).toBe("missing");
		expect(fx.deletions()).toEqual([]);
		expect(fx.resources.has("old-worker")).toBe(true);
	});

	it("refuses a missing transition record unless the resource is pinned", async () => {
		const fx = await fixture({ serving: "match" });
		const retirement = { ...fx.request.plan, intent: "decommission" };
		expect(await fx.provider.describeTeardown(retirement)).toMatchObject({
			kept: ["app"],
		});
		const unpinned = createResolverHostingTransitionProvider({
			...fx.defaults,
			resourceIdentities: new Map(),
		});
		await expect(unpinned.describeTeardown(retirement)).rejects.toMatchObject({
			code: "HOBO_HOSTING_EVIDENCE_INVALID",
			message: expect.stringContaining("prior-creation is not recorded"),
		});
	});

	it("deletes a resource that an earlier version of the deployment created", async () => {
		const billed: WorkerIdentity[] = [];
		const fx = await fixture({
			serving: "match",
			provider: {
				billing: {
					observe: async (request) =>
						billed.map((worker) => bill(request, worker, 3)),
				},
			},
		});
		const first = await supervised(fx);
		await first.install();
		const [created] = await fx.createdIdentities();
		if (!created) throw new Error("missing created Worker");
		billed.push(created);
		const { targetPlanId } = first.move;
		const installed = fx.defaults.artifacts.get(targetPlanId);
		const digests = fx.defaults.resourceArtifacts.get(targetPlanId);
		if (!installed || !digests) throw new Error("fixture artifact missing");
		const upgrade: DeploymentPlan = { ...installed, objective: "min-latency" };
		const upgradeId = hashDeploymentPlan(upgrade);
		const second = await supervised({
			...fx,
			provider: createResolverHostingTransitionProvider({
				...fx.defaults,
				artifacts: new Map([...fx.defaults.artifacts, [upgradeId, upgrade]]),
				resourceArtifacts: new Map([
					...fx.defaults.resourceArtifacts,
					[upgradeId, digests],
				]),
				resourceIdentities: new Map([[upgradeId, new Map([["app", created]])]]),
			}),
		});
		const move = second.approve({
			...first.move,
			transitionId: "upgrade",
			sourcePlanId: targetPlanId,
			sourceIncarnationId: first.move.transitionId,
			targetPlanId: upgradeId,
			sourceLiabilities: first.move.destinationLiabilities,
			destinationLiabilities: first.move.destinationLiabilities.map((row) => ({
				...row,
				evidenceRef: "provider-funded-entitlement:upgrade",
			})),
		});
		await second.propose(move);
		const upgraded = {
			...move,
			destinationLiabilities: first.move.destinationLiabilities,
		};
		const forgetful = await supervised({
			...fx,
			provider: createResolverHostingTransitionProvider({
				...fx.defaults,
				artifacts: new Map([[upgradeId, upgrade]]),
				resourceArtifacts: new Map([[upgradeId, digests]]),
				resourceIdentities: new Map(),
			}),
		});
		await expect(
			forgetful.down(
				forgetful.approve({
					...forgetful.retirementOf(upgraded),
					transitionId: "forgetful-retirement",
				}),
			),
		).rejects.toMatchObject({
			code: "HOBO_HOSTING_EVIDENCE_INVALID",
			message: expect.stringContaining(`artifact ${targetPlanId}`),
			remediation: [expect.stringContaining("earlier artifacts")],
		});
		expect(fx.deletions()).toEqual([]);
		fx.route.active = false;
		const down = await second.down(second.retirementOf(upgraded));
		expect(down, JSON.stringify(down)).toMatchObject({ status: "destroyed" });
		expect(down.progress).toHaveLength(1);
		expect(fx.deletions()).toEqual([created.logicalId]);
	});

	it("settles a healthy first install whose database may not be deleted", async () => {
		const created: WorkerIdentity[] = [];
		const fx = await fixture({
			serving: "match",
			database: true,
			plans: nothingBefore,
			provider: {
				billing: {
					observe: async (request) =>
						created.map((worker) => bill(request, worker, 3)),
				},
			},
		});
		const host = await supervised(fx);
		await host.install();
		created.push(...(await fx.createdIdentities()));
		const state = await host.resume();
		expect(state.phase, state.blockedReason).toBe(
			HostingTransitionPhase.SETTLED,
		);
		expect(fx.deletions()).toEqual([]);
	});

	it("removes a failed first install and settles it once its final bill arrives", async () => {
		let clock = 1000;
		const billed: WorkerIdentity[] = [];
		const fx = await fixture({
			serving: "wrong-health",
			nowMs: () => clock,
			plans: nothingBefore,
			provider: {
				billing: {
					observe: async (request) =>
						billed.map((worker) => bill(request, worker, 3)),
				},
			},
		});
		const host = await supervised(fx);
		expect(await fx.provider.unconfirmedRoute(host.move, "target")).toBe(
			"route:target",
		);
		await host.install();
		const workers = await fx.createdIdentities();
		const created = workers.map((worker) => worker.logicalId);
		expect(created).toHaveLength(1);
		const down = await host.down();
		expect(fx.deletions(), JSON.stringify(down)).toEqual(created);
		expect(down).toMatchObject({
			status: "needs-human",
			progress: [
				{
					type: "hosting.TransitionObserved",
					detail: expect.stringContaining("waiting for the final bill"),
				},
			],
		});
		expect(down).not.toHaveProperty("unverifiedResources");
		for (let rerun = 0; rerun < 5; rerun++) {
			clock += 20;
			const again = await host.down();
			expect(again.status).toBe("needs-human");
			expect(JSON.stringify(again)).not.toContain("BLOCKED");
		}
		expect(host.budget.row("hosting:tenant:move").status).toBe("uncertain");

		billed.push(...workers);
		clock += 20;
		expect(await host.down()).toMatchObject({
			status: "destroyed",
			progress: [{ detail: expect.stringContaining("final bill is settled") }],
		});
		expect(host.budget.row("hosting:tenant:move")).toMatchObject({
			status: "settled",
			settledMicros: 3,
		});
		expect(fx.deletions()).toEqual(created);
		expect(fx.routingCalls).toEqual([]);
	});

	it("settles a removed install but stays open while its served route is unconfirmed", async () => {
		let clock = 1000;
		const billed: WorkerIdentity[] = [];
		const fx = await fixture({
			serving: "match",
			nowMs: () => clock,
			plans: nothingBefore,
			provider: {
				billing: {
					observe: async (request) =>
						billed.map((worker) => bill(request, worker, 3)),
				},
			},
		});
		const host = await supervised(fx);
		await host.install();
		const [worker] = await fx.createdIdentities();
		if (!worker) throw new Error("missing created Worker");
		await host.shift();
		const down = await host.down();
		expect(fx.routingCalls, JSON.stringify(down)).toEqual([
			"route:target",
			"revoke:route:target",
		]);
		const created = worker.logicalId;
		fx.reappearAtProvider(created);
		clock += 20;
		const present = await host.down();
		expect(present).toMatchObject({
			status: "needs-human",
			unverifiedResources: ["app"],
		});
		expect(JSON.stringify(present)).not.toMatch(
			/resources are deleted|still running/u,
		);

		fx.removeAtProvider(created);
		billed.push(worker);
		clock += 20;
		fx.route.reported = "unknown";
		expect(await host.down()).toMatchObject({
			status: "needs-human",
			unverifiedResources: ["route:target"],
		});
		expect(host.budget.row("hosting:tenant:move").status).toBe("settled");
		fx.route.reported = undefined;
		expect((await host.down()).status).toBe("destroyed");
		expect(fx.deletions()).toEqual([created]);
	});

	it("names the owner of a hold that a plan with an earlier version keeps open", async () => {
		const fx = await fixture({
			serving: "wrong-health",
			plans: (source) => {
				nothingBefore(source);
			},
		});
		fx.route.active = false;
		fx.request.plan.sourceIncarnationId = "earlier-version";
		const host = await supervised(fx);
		await host.install();
		const down = await host.down();
		expect(fx.deletions()).toHaveLength(1);
		expect(down).toMatchObject({
			status: "needs-human",
			progress: [
				{},
				{ detail: expect.stringContaining("no rerun is needed") },
				{
					type: "resource.BudgetHeld",
					detail: expect.stringContaining("hosting:tenant:move"),
				},
			],
		});
		expect(JSON.stringify(down)).not.toContain("waiting for the final bill");
	});

	it("never lets a failed first install delete itself until its owner runs down", async () => {
		let clock = 1000;
		const fx = await fixture({
			serving: "match",
			nowMs: () => clock,
			plans: nothingBefore,
		});
		const host = await supervised(fx, 3);
		await host.install();
		const created = [...fx.resources].filter((name) =>
			name.startsWith("hobo-"),
		);
		for (let run = 0; run < 2; run++) {
			const state = await host.resume();
			expect(state.operation?.action).toBe(HostingTransitionAction.PREPARE);
			expect(state.cancelRequested).toBe(false);
			clock += 20;
		}
		expect(fx.deletions()).toEqual([]);
		expect(fx.routingCalls).toEqual([]);
		clock += 10 * host.move.operationTimeoutMs;
		const down = await host.down();
		expect(fx.deletions(), JSON.stringify(down)).toEqual(created);
		expect(fx.routingCalls).toEqual([]);
	});

	async function failedInstall(
		nowMs: () => number,
		provider: Partial<ProviderOptions> = {},
		serving: "match" | "wrong-health" = "wrong-health",
	) {
		const fx = await fixture({
			serving,
			database: true,
			nowMs,
			plans: nothingBefore,
			provider,
		});
		const host = await supervised(fx);
		await host.install();
		const [database = "", app = ""] = [...fx.resources].filter((name) =>
			name.startsWith("hobo-"),
		);
		return { fx, host, database, app };
	}
	const approved = {
		destructiveResourceApprovals: new Map([["deploy", new Set(["database"])]]),
	};

	it("never deletes the database after an uncertain application delete", async () => {
		let clock = 1000;
		const { fx, host, database, app } = await failedInstall(
			() => clock,
			approved,
		);
		fx.failingDeletes.add(app);
		let down = await host.down();
		const sent = fx.deletions();
		expect(new Set(sent)).toEqual(new Set([app]));
		for (let rerun = 0; rerun < 4; rerun++) {
			clock += 20;
			down = await host.down();
			expect(down).toMatchObject({
				status: "needs-human",
				unverifiedResources: ["app", "database"],
			});
		}
		expect(down.progress).toContainEqual({
			type: "resource.TeardownBlocked",
			detail: expect.stringMatching(/^BLOCKED: .*; fix the cause and rerun/u),
		});
		expect(fx.deletions()).toEqual(sent);
		fx.removeAtProvider(app);
		fx.removeAtProvider(database);
		expect(await host.down()).toMatchObject({
			progress: [{ detail: expect.stringContaining("to confirm it") }],
		});
		clock += 20;
		const confirmed = await host.down();
		expect(confirmed).not.toHaveProperty("unverifiedResources");
		expect(confirmed.progress).toEqual([
			{
				type: "hosting.TransitionObserved",
				detail: expect.stringContaining("waiting for the final bill"),
			},
		]);
	});

	it("sends nothing until every check of the teardown passes", async () => {
		let clock = 1000;
		const refused = await failedInstall(() => clock);
		await expect(refused.host.down()).rejects.toMatchObject({
			code: "HOBO_HOSTING_EVIDENCE_INVALID",
			message: expect.stringContaining("retention policy approval"),
		});
		expect(refused.fx.routingCalls).toEqual([]);
		expect(refused.fx.deletions()).toEqual([]);

		const { fx, host, database, app } = await failedInstall(
			() => clock,
			approved,
		);
		fx.route.broken = true;
		await expect(host.down()).rejects.toThrow("route status timed out");
		expect(fx.deletions()).toEqual([]);
		fx.route.broken = false;
		clock += 10 * host.move.operationTimeoutMs;
		await host.down();
		expect(fx.deletions()).toEqual([app, database]);
	});

	it.each(["unknown", "partial"] as const)(
		"lists a route with %s status as unverified",
		async (reported) => {
			let clock = 1000;
			const { fx, host } = await failedInstall(() => clock, approved, "match");
			await host.shift();
			fx.route.reported = reported;
			clock += host.move.operationTimeoutMs;
			const down = await host.down();
			expect(fx.deletions()).toHaveLength(2);
			expect(down).toMatchObject({
				status: "needs-human",
				unverifiedResources: ["route:target"],
			});
			expect(JSON.stringify(down)).not.toContain("is deleted");
		},
	);

	it("never revokes a route that belongs to another tenant", async () => {
		const fx = await fixture({
			serving: "wrong-health",
			plans: nothingBefore,
		});
		const configured = fx.defaults.routing.get("deploy");
		if (!configured) throw new Error("fixture route missing");
		const { target } = configured;
		const host = await supervised({
			...fx,
			provider: createResolverHostingTransitionProvider({
				...fx.defaults,
				routing: new Map([
					[
						"deploy",
						{
							...configured,
							target: {
								...target,
								intent: { ...target.intent, tenantId: "neighbour" },
							},
						},
					],
				]),
			}),
		});
		await host.install();
		await expect(host.down()).rejects.toMatchObject({
			code: "HOBO_HOSTING_EVIDENCE_INVALID",
			message: expect.stringContaining("missing or foreign"),
		});
		expect(fx.routingCalls).toEqual([]);
		expect(fx.deletions()).toEqual([]);
	});

	it("waits for a failed first install to stop before deleting, then names what it cannot confirm", async () => {
		let clock = 1000;
		const fx = await fixture({
			serving: "match",
			irrevocable: true,
			nowMs: () => clock,
			plans: nothingBefore,
		});
		const host = await supervised(fx);
		await host.install();
		await host.shift();
		const [created = ""] = [...fx.resources].filter((name) =>
			name.startsWith("hobo-"),
		);
		fx.resources.delete(created);
		expect(await host.down()).toMatchObject({
			status: "needs-human",
			progress: [
				{
					detail: expect.stringContaining(
						`rerun \`hobo down\` after ${new Date(1000 + host.move.operationTimeoutMs).toISOString()}`,
					),
				},
			],
		});
		expect(fx.deletions()).toEqual([]);
		clock += host.move.operationTimeoutMs;
		fx.resources.add(created);
		expect(await host.down()).toMatchObject({
			status: "needs-human",
			unverifiedResources: ["route:target"],
			progress: [
				{},
				{
					type: "resource.OutcomeUnverified",
					resourceId: "route:target",
					detail: expect.stringContaining("rerun `hobo down` to confirm"),
				},
			],
		});
		expect(fx.deletions()).toEqual([created]);
	});

	it("refuses a plan it cannot bind to exact, funded resources before any call", async () => {
		const first = (change: Partial<DeploymentPlan["resources"][number]>) => ({
			plans: (_source: DeploymentPlan, target: DeploymentPlan) => {
				target.resources[0] = { ...target.resources[0], ...change };
			},
		});
		for (const [options, reason] of [
			[first({ productId: "" }), "exact provider/product/parameter binding"],
			[first({ productId: "unknown" }), "authoritative lifecycle reads"],
			[{ provider: { resourceArtifacts: new Map() } }, "content digest"],
			[{ provider: { resourceIdentities: new Map() } }, "resource inventory"],
			[
				{
					plans: (_source: DeploymentPlan, target: DeploymentPlan) => {
						target.dependencyOrder.push("ghost");
					},
				},
				"unknown resource",
			],
		] as const) {
			const fx = await fixture(options);
			await expect(fx.provider.execute(fx.request), reason).rejects.toThrow(
				reason,
			);
			if (reason !== "unknown resource") expect(fx.calls).toEqual([]);
		}
		const unfunded = await fixture();
		for (const row of unfunded.request.plan.commitment?.allocations ?? [])
			row.providerCharges = [];
		await expect(unfunded.provider.execute(unfunded.request)).rejects.toThrow(
			"no funded exposure",
		);
		const unnamed = await fixture();
		unnamed.request.plan.sourceIncarnationId = "";
		await expect(unnamed.provider.execute(unnamed.request)).rejects.toThrow(
			"native incarnation identity",
		);
		const observing = await fixture();
		await expect(observing.run(HostingTransitionAction.SETTLE)).rejects.toThrow(
			"cannot mutate provider state",
		);
		for (const fx of [unfunded, unnamed, observing])
			expect(fx.calls).toEqual([]);
	});
});
