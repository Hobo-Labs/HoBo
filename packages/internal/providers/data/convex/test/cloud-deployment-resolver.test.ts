/**
 * Convex: the cloud-deployment resolver over the Management
 * API (PACT-replayed fixtures), I14 coverage and traffic profile, typed
 * refusals, wire contract and a credential-gated live lane.
 */
import {
	createBoundedFetchTransport,
	type HttpTransport,
	matchTrafficRoutingOfferings,
	parseTrafficRoutingProviderProfile,
	type ResolveRequest,
	ResolverError,
	type TransportRequest,
} from "@hobo/core";
import type { JsonValue } from "@hobo/core/json";
import { parsePactDocument } from "@hobo/testing-contract-harness";
import {
	type PactLifecycle,
	type PactWorld,
	pactBackedTransport,
} from "@hobo/testing-core";
import { afterEach, describe, expect, it } from "vitest";
import { describeResolverConformance } from "../../../../testing/conformance/test/resolver-conformance.js";
import managementPactJson from "../contracts/provider-convex-management.pact.json" with {
	type: "json",
};
import {
	CONVEX_CLOUD_DEPLOYMENT_PRODUCT_ID,
	CONVEX_HOSTING_COVERAGE,
	CONVEX_MANAGEMENT_API_ORIGIN,
	CONVEX_RESOLVED_PRODUCT_IDS,
	CONVEX_TRAFFIC_ROUTING_ABSENT,
	CONVEX_TRAFFIC_ROUTING_PROFILE,
	CONVEX_UNRESOLVED_PRODUCTS,
	convexProductRefusal,
	convexResolverRegistry,
	type ResolverMetricPoint,
} from "../src/index.js";
import { cueVet } from "./support/cue-vet.js";

const TOKEN = "convex-conformance-team-token";
const scope = { teamId: "4242", projectId: "7777" };

const pact = parsePactDocument(
	managementPactJson,
	"contracts/provider-convex-management.pact.json",
);
const TOKEN_DETAILS = "GET /v1/token_details";
type TokenScope = "bound team" | "another team" | "project token";
const tokenScopes: PactLifecycle = {
	initial: "bound team",
	created: "bound team",
	creates: [],
	identity: "client-supplied",
	answers: {
		"bound team": {},
		"another team": {
			[TOKEN_DETAILS]: "read a team access token scoped to another team",
		},
		"project token": { [TOKEN_DETAILS]: "read a project access token" },
	},
	transitions: {},
};

const worlds: PactWorld[] = [];
afterEach(() => {
	for (const world of worlds.splice(0)) {
		expect(world.countUnmatched()).toBe(0);
		expect(world.fidelityViolations()).toEqual([]);
	}
});

function pactWorld(scope: TokenScope = "bound team") {
	const world = pactBackedTransport(pact, {
		lifecycle: { ...tokenScopes, initial: scope },
	});
	worlds.push(world);
	const calls: TransportRequest[] = [];
	const transport: HttpTransport = (call) => {
		calls.push(call);
		return world.transport(call);
	};
	return {
		calls,
		transport,
		mutations: () => world.calls.filter((call) => call.method !== "GET").length,
	};
}

const unavailable: HttpTransport = async () => ({
	status: 503,
	headers: { "content-type": "text/plain" },
	body: "upstream unavailable",
});
function listingOf(body: JsonValue): HttpTransport {
	const world = pactWorld();
	return async (call) =>
		new URL(call.url).pathname.endsWith("/list_deployments")
			? {
					status: 200,
					headers: { "content-type": "application/json" },
					body: JSON.stringify(body),
				}
			: world.transport(call);
}

function request(
	desired: Record<string, JsonValue> = {},
	physicalId?: string,
): ResolveRequest {
	const ref = {
		slot: "api" as const,
		productId: CONVEX_CLOUD_DEPLOYMENT_PRODUCT_ID,
		logicalId: "backend",
	};
	return {
		ref: physicalId === undefined ? ref : { ...ref, physicalId },
		desired: {
			...scope,
			deploymentName: "happy-otter-123",
			deploymentType: "prod",
			...desired,
		},
		credentialRef: "vault://convex/team",
	};
}
function registry(extra: { metrics?: ResolverMetricPoint[] } = {}) {
	const points = extra.metrics;
	const base = { ...scope, resolveCredential: async () => TOKEN };
	if (!points) return convexResolverRegistry(base);
	return convexResolverRegistry({
		...base,
		metrics: {
			async metrics(batch: readonly ResolverMetricPoint[]) {
				points.push(...batch);
			},
		},
		nowMs: () => 7,
	});
}
function resolver() {
	const found = registry().get(CONVEX_CLOUD_DEPLOYMENT_PRODUCT_ID);
	if (!found) throw new Error("cloud deployment resolver is not registered");
	return found;
}
async function rejection(promise: Promise<unknown>): Promise<ResolverError> {
	try {
		await promise;
	} catch (error) {
		if (error instanceof ResolverError) return error;
		throw error;
	}
	throw new Error("expected a ResolverError");
}

describe("Convex cloud deployment resolver (Management API)", () => {
	it("emits only requests declared by the consumer pact, with a bearer token at the pinned origin", async () => {
		const world = pactWorld();
		await resolver().reconcile(request(), world.transport);
		expect(
			world.calls.map((call) => `${call.method} ${new URL(call.url).pathname}`),
		).toEqual([
			"GET /v1/token_details",
			"GET /v1/projects/7777/list_deployments",
		]);
		for (const call of world.calls) {
			expect(new URL(call.url).origin).toBe(CONVEX_MANAGEMENT_API_ORIGIN);
			expect(call.headers.authorization).toBe(`Bearer ${TOKEN}`);
		}
	});
	it("adopts an existing deployment by name and reports it ready from observation", async () => {
		const world = pactWorld();
		const outcome = await resolver().reconcile(request(), world.transport);
		expect(outcome.action).toBe("adopt");
		expect(outcome.physicalId).toBe("happy-otter-123");
		expect(outcome.outputs).toMatchObject({
			deploymentName: "happy-otter-123",
			deploymentType: "prod",
			deploymentUrl: "https://happy-otter-123.convex.cloud",
			servingEndpoint: "https://happy-otter-123.convex.cloud",
			ready: true,
			operationConfirmed: true,
			operationTerminal: true,
			lifecycleStatus: "ready",
			codeVersionObserved: false,
		});
		expect(outcome.outputs.artifactDigest).toBeUndefined();
	});
	it("is a noop once the physical identity is pinned", async () => {
		const outcome = await resolver().reconcile(
			request({}, "happy-otter-123"),
			pactWorld().transport,
		);
		expect(outcome.action).toBe("noop");
	});
	it("refuses creation: a missing deployment is never created by guesswork", async () => {
		const error = await rejection(
			resolver().reconcile(
				request({ deploymentName: "missing-name-999" }),
				pactWorld().transport,
			),
		);
		expect(error.code).toBe("RESOLVER_PROVIDER_REJECTED");
		expect(error.message).toMatch(/Remediation:/u);
	});
	it("read reports unknown (undefined) for a deployment the listing does not show", async () => {
		expect(
			await resolver().read?.(
				request({ deploymentName: "missing-name-999" }),
				pactWorld().transport,
			),
		).toBeUndefined();
	});
	it("refuses a deployment whose type differs from the desired type", async () => {
		const error = await rejection(
			resolver().reconcile(
				request({ deploymentType: "dev" }),
				pactWorld().transport,
			),
		);
		expect(error.code).toBe("RESOLVER_PROVIDER_REJECTED");
	});
	it("refuses a token scoped to another team", async () => {
		const error = await rejection(
			resolver().reconcile(request(), pactWorld("another team").transport),
		);
		expect(error.message).toMatch(/another team/u);
	});
	it("refuses a project token: delivery needs team scope to list deployments", async () => {
		const error = await rejection(
			resolver().reconcile(request(), pactWorld("project token").transport),
		);
		expect(error.code).toBe("RESOLVER_PROVIDER_REJECTED");
	});
	it("refuses desired scope that differs from the bound team/project", async () => {
		const error = await rejection(
			resolver().reconcile(request({ projectId: "1" }), pactWorld().transport),
		);
		expect(error.message).toMatch(/bound team\/project/u);
	});
	it("refuses desired parameters it does not implement instead of ignoring them", async () => {
		const error = await rejection(
			resolver().reconcile(request({ region: "eu" }), pactWorld().transport),
		);
		expect(error.message).toMatch(/desired\.region/u);
	});
	it("refuses a malformed deployment name before any call", async () => {
		const world = pactWorld();
		const error = await rejection(
			resolver().reconcile(
				request({ deploymentName: "Bad Name" }),
				world.transport,
			),
		);
		expect(error.code).toBe("RESOLVER_PROVIDER_REJECTED");
		expect(world.calls).toHaveLength(0);
	});
	it("treats a non-2xx answer as a provider rejection", async () => {
		const error = await rejection(resolver().reconcile(request(), unavailable));
		expect(error.message).toMatch(/HTTP 503/u);
	});
	it("treats an unparseable listing as RESOLVER_OUTPUT_UNPARSEABLE", async () => {
		const error = await rejection(
			resolver().reconcile(request(), listingOf({ not: "a list" })),
		);
		expect(error.code).toBe("RESOLVER_OUTPUT_UNPARSEABLE");
	});
	it("refuses a missing or malformed team token", async () => {
		const registryWithoutToken = convexResolverRegistry({
			...scope,
			resolveCredential: async () => "",
		});
		const error = await rejection(
			registryWithoutToken
				.get(CONVEX_CLOUD_DEPLOYMENT_PRODUCT_ID)
				?.reconcile(request(), pactWorld().transport) ?? Promise.resolve(),
		);
		expect(error.code).toBe("RESOLVER_CREDENTIAL_MISSING");
	});
	it("refuses delete: retirement is an operator action, never a guessed project deletion", async () => {
		const world = pactWorld();
		const error = await rejection(
			resolver().delete(request({}, "happy-otter-123"), world.transport),
		);
		expect(error.code).toBe("RESOLVER_PROVIDER_REJECTED");
		expect(world.mutations()).toBe(0);
	});
	it("refuses a foreign product on the resolver", async () => {
		const foreign = {
			...request(),
			ref: { ...request().ref, productId: "convex.functions/v1" },
		};
		const error = await rejection(
			resolver().reconcile(foreign, pactWorld().transport),
		);
		expect(error.code).toBe("RESOLVER_PRODUCT_UNSUPPORTED");
	});
	it("refuses scope options that are not identifiers at construction", () => {
		expect(() =>
			convexResolverRegistry({
				teamId: "../x",
				projectId: "7777",
				resolveCredential: async () => TOKEN,
			}),
		).toThrow(ResolverError);
	});
	it("emits resolver metrics", async () => {
		const points: ResolverMetricPoint[] = [];
		await registry({ metrics: points })
			.get(CONVEX_CLOUD_DEPLOYMENT_PRODUCT_ID)
			?.reconcile(request(), pactWorld().transport);
		expect(points[0]?.attributes).toMatchObject({
			"hobo.provider.id": "convex",
			"hobo.resolver.action": "adopt",
		});
	});
	it("outputs satisfy #ConvexCloudDeploymentOutputs with actual CUE", async () => {
		const outcome = await resolver().reconcile(
			request(),
			pactWorld().transport,
		);
		expect(() =>
			cueVet(
				"cloud_deployment.cue",
				"#ConvexCloudDeploymentOutputs",
				JSON.stringify(outcome.outputs),
			),
		).not.toThrow();
	});
});

describe("Convex traffic profile and coverage (I14)", () => {
	it("preserves its provider ID, parses unchanged, in-process floor only", () => {
		expect(CONVEX_TRAFFIC_ROUTING_PROFILE.provider).toBe("convex");
		expect(
			parseTrafficRoutingProviderProfile(
				JSON.parse(JSON.stringify(CONVEX_TRAFFIC_ROUTING_PROFILE)),
			),
		).toEqual(CONVEX_TRAFFIC_ROUTING_PROFILE);
		expect(
			CONVEX_TRAFFIC_ROUTING_PROFILE.offerings.map((entry) => entry.id),
		).toEqual(["inprocess.weighted"]);
		expect(CONVEX_TRAFFIC_ROUTING_ABSENT).toHaveLength(16);
	});
	it("a required canary is refused (I6)", () => {
		expect(
			matchTrafficRoutingOfferings(CONVEX_TRAFFIC_ROUTING_PROFILE, {
				features: ["edge.canary"],
				negotiation: "require",
			}).kind,
		).toBe("none");
	});
	it("resolves the cloud deployment; refuses functions, self-hosted and local forms", () => {
		expect(CONVEX_RESOLVED_PRODUCT_IDS).toEqual([
			CONVEX_CLOUD_DEPLOYMENT_PRODUCT_ID,
		]);
		expect(CONVEX_UNRESOLVED_PRODUCTS.map((entry) => entry.productId)).toEqual([
			"convex.functions/v1",
			"convex.local-accountless/v1",
			"convex.selfhosted-oci/v1",
		]);
		expect(convexProductRefusal("convex.functions/v1")?.code).toBe(
			"RESOLVER_PRODUCT_UNSUPPORTED",
		);
		expect(convexProductRefusal("convex.functions/v1")?.message).toMatch(
			/RunbookExecutor|hobo:resolver/u,
		);
	});
	it("coverage satisfies #HostingCoverage with actual CUE", () => {
		expect(() =>
			cueVet(
				"hosting_coverage.cue",
				"#HostingCoverage",
				JSON.stringify(CONVEX_HOSTING_COVERAGE),
			),
		).not.toThrow();
	});
});

describeResolverConformance("convex", () => {
	const world = pactWorld();
	return {
		registry: registry(),
		coverage: CONVEX_HOSTING_COVERAGE,
		request: request({}, "happy-otter-123"),
		transport: world.transport,
		mutations: world.mutations,
		secret: TOKEN,
	};
});

const live = {
	token: process.env.CONVEX_LIVE_TEAM_TOKEN,
	teamId: process.env.CONVEX_LIVE_TEAM_ID,
	projectId: process.env.CONVEX_LIVE_PROJECT_ID,
	deploymentName: process.env.CONVEX_LIVE_DEPLOYMENT_NAME,
	deploymentType: process.env.CONVEX_LIVE_DEPLOYMENT_TYPE,
};
describe.skipIf(!Object.values(live).every((value) => Boolean(value)))(
	"Convex live lane (read-only; skipped: set CONVEX_LIVE_TEAM_TOKEN, CONVEX_LIVE_TEAM_ID, CONVEX_LIVE_PROJECT_ID, CONVEX_LIVE_DEPLOYMENT_NAME, CONVEX_LIVE_DEPLOYMENT_TYPE)",
	() => {
		it("observes the named deployment without mutating anything", async () => {
			const outcome = await convexResolverRegistry({
				teamId: String(live.teamId),
				projectId: String(live.projectId),
				resolveCredential: async () => String(live.token),
			})
				.get(CONVEX_CLOUD_DEPLOYMENT_PRODUCT_ID)
				?.read?.(
					{
						ref: {
							slot: "api",
							productId: CONVEX_CLOUD_DEPLOYMENT_PRODUCT_ID,
							logicalId: "live",
						},
						desired: {
							teamId: String(live.teamId),
							projectId: String(live.projectId),
							deploymentName: String(live.deploymentName),
							deploymentType: String(live.deploymentType),
						},
						credentialRef: "env://CONVEX_LIVE_TEAM_TOKEN",
					},
					createBoundedFetchTransport({ fetchImpl: globalThis.fetch }),
				);
			expect(outcome?.physicalId).toBe(live.deploymentName);
			expect(JSON.stringify(outcome)).not.toContain(String(live.token));
		});
	},
);
