/**
 * Flux: the observation-only flux.app/v1 resolver over the
 * public FluxOS API (PACT-replayed fixtures), I14 coverage and traffic
 * profile, typed refusals, wire contract and a gated live lane.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
	createBoundedFetchTransport,
	type HttpTransport,
	matchTrafficRoutingOfferings,
	parseTrafficRoutingProviderProfile,
	type ResolveRequest,
	ResolverError,
} from "@hobo/core";
import { isJsonObject, type JsonObject, type JsonValue } from "@hobo/core/json";
import { describeResolverConformance } from "@hobo/testing-conformance/cloud";
import {
	type PactDocument,
	parsePactDocument,
} from "@hobo/testing-contract-harness";
import {
	type ChaosInjection,
	type ChaosTransport,
	chaosTransport,
	type PactLifecycle,
	type PactWorld,
	pactBackedTransport,
} from "@hobo/testing-core";
import { afterEach, describe, expect, it } from "vitest";
import {
	FLUX_API_ORIGIN,
	FLUX_APP_PRODUCT_ID,
	FLUX_HOSTING_COVERAGE,
	FLUX_RESOLVED_PRODUCT_IDS,
	FLUX_TRAFFIC_ROUTING_ABSENT,
	FLUX_TRAFFIC_ROUTING_PROFILE,
	FLUX_UNRESOLVED_PRODUCTS,
	fluxProductRefusal,
	fluxResolverRegistry,
	type ResolverMetricPoint,
} from "../src/index.js";
import { cueVet } from "./support/cue-vet.js";

const DIGEST = `sha256:${"1".repeat(64)}`;
const IMAGE = `ghcr.io/hobo/shop@${DIGEST}`;
const OWNER = "1HoBoOwnerAddressExample111111111";

const PACT_PATH = fileURLToPath(
	new URL("../contracts/provider-flux-apps.pact.json", import.meta.url),
);
const PACT: PactDocument = parsePactDocument(
	JSON.parse(readFileSync(PACT_PATH, "utf8")),
	PACT_PATH,
);
const SPEC_ROUTE = "GET /apps/appspecifications/hoboshop";
const LOCATION_ROUTE = "GET /apps/location/hoboshop";

type AppState = "registered" | "degraded" | "foreign" | "two-components";

function appLifecycle(initial: AppState): PactLifecycle {
	return {
		initial,
		created: "registered",
		creates: [],
		identity: "client-supplied",
		answers: {
			registered: {},
			degraded: {
				[LOCATION_ROUTE]:
					"read where an app runs while one of its instances is up",
			},
			foreign: {
				[SPEC_ROUTE]:
					"read the specification of an app another owner registered",
			},
			"two-components": {
				[SPEC_ROUTE]:
					"read the registered specification of a two-component app",
			},
		},
		transitions: {},
	};
}

const opened: { world: PactWorld; chaos: ChaosTransport; faults: number }[] =
	[];

afterEach(() => {
	for (const { world, chaos, faults } of opened.splice(0)) {
		expect(world.countUnmatched()).toBe(0);
		expect(world.fidelityViolations()).toEqual([]);
		expect(chaos.fired).toHaveLength(faults);
	}
});

function pactWorld(
	plan: {
		readonly state?: AppState;
		readonly substitutes?: Readonly<Record<number, JsonValue>>;
		readonly faults?: readonly ChaosInjection[];
	} = {},
) {
	const world = pactBackedTransport(PACT, {
		lifecycle: appLifecycle(plan.state ?? "registered"),
	});
	const substituting: HttpTransport = async (call) => {
		const substitute = plan.substitutes?.[world.calls.length];
		const served = await world.transport(call);
		if (substitute === undefined) return served;
		return {
			status: 200,
			headers: { "content-type": "application/json" },
			body: JSON.stringify(substitute),
		};
	};
	const faults = plan.faults ?? [];
	const chaos = chaosTransport(substituting, faults);
	opened.push({ world, chaos, faults: faults.length });
	return {
		get calls() {
			return chaos.calls;
		},
		transport: chaos.transport,
		mutations: () => chaos.calls.filter((call) => call.method !== "GET").length,
	};
}

function recordedSpec(): JsonObject {
	const body = PACT.interactions.find(
		(entry) =>
			entry.description === "read the registered specification of an app",
	)?.response.body;
	if (!isJsonObject(body) || !isJsonObject(body.data))
		throw new Error("the pact records no app specification");
	return body.data;
}

function spec(changes: JsonObject): JsonValue {
	return { status: "success", data: { ...recordedSpec(), ...changes } };
}

function request(
	desired: JsonObject = {},
	physicalId?: string,
): ResolveRequest {
	const ref = {
		slot: "service" as const,
		productId: FLUX_APP_PRODUCT_ID,
		logicalId: "shop",
	};
	return {
		ref: physicalId === undefined ? ref : { ...ref, physicalId },
		desired: {
			appName: "hoboshop",
			owner: OWNER,
			images: { web: IMAGE },
			...desired,
		},
		credentialRef: "vault://flux/unused",
	};
}
function resolver() {
	const found = fluxResolverRegistry().get(FLUX_APP_PRODUCT_ID);
	if (!found) throw new Error("flux app resolver is not registered");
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

describe("Flux app resolver (public FluxOS API, observation only)", () => {
	it("issues only the two GETs declared by the consumer pact, unauthenticated, at the pinned origin", async () => {
		const world = pactWorld();
		await resolver().reconcile(request(), world.transport);
		expect(
			world.calls.map((call) => `${call.method} ${new URL(call.url).pathname}`),
		).toEqual([
			"GET /apps/appspecifications/hoboshop",
			"GET /apps/location/hoboshop",
		]);
		for (const call of world.calls) {
			expect(new URL(call.url).origin).toBe(FLUX_API_ORIGIN);
			expect(call.headers.authorization).toBeUndefined();
			expect(call.headers.zelidauth).toBeUndefined();
		}
	});
	it("adopts a matching app and is ready when enough instances run", async () => {
		const outcome = await resolver().reconcile(
			request(),
			pactWorld().transport,
		);
		expect(outcome.action).toBe("adopt");
		expect(outcome.physicalId).toBe("hoboshop");
		expect(outcome.outputs).toMatchObject({
			appName: "hoboshop",
			owner: OWNER,
			instances: 3,
			runningInstances: 3,
			artifactDigest: DIGEST,
			ready: true,
			operationConfirmed: true,
			operationTerminal: true,
			lifecycleStatus: "ready",
		});
	});
	it("never copies environment parameters into outputs", async () => {
		const outcome = await resolver().reconcile(
			request(),
			pactWorld().transport,
		);
		expect(JSON.stringify(outcome)).not.toContain("PUBLIC_MODE");
	});
	it("is a noop once the physical identity is pinned", async () => {
		const outcome = await resolver().reconcile(
			request({}, "hoboshop"),
			pactWorld().transport,
		);
		expect(outcome.action).toBe("noop");
	});
	it("reports pending, never ready, while fewer instances run than registered (I5)", async () => {
		const outcome = await resolver().reconcile(
			request(),
			pactWorld({ state: "degraded" }).transport,
		);
		expect(outcome.outputs).toMatchObject({
			ready: false,
			lifecycleStatus: "pending",
			runningInstances: 1,
		});
	});
	it("honours a stricter desired minInstances", async () => {
		const outcome = await resolver().reconcile(
			request({ minInstances: 5 }),
			pactWorld().transport,
		);
		expect(outcome.outputs.ready).toBe(false);
	});
	it("counts each node once even if listed twice", async () => {
		const outcome = await resolver().reconcile(
			request(),
			pactWorld({
				substitutes: {
					1: {
						status: "success",
						data: [
							{ name: "hoboshop", ip: "203.0.113.10:16127" },
							{ name: "hoboshop", ip: "203.0.113.10:16127" },
							{ name: "hoboshop", ip: "203.0.113.11:16127" },
						],
					},
				},
			}).transport,
		);
		expect(outcome.outputs.runningInstances).toBe(2);
	});
	it("refuses registration of an absent app: it needs the owner's signature and payment", async () => {
		const error = await rejection(
			resolver().reconcile(
				request({ appName: "missingapp" }),
				pactWorld().transport,
			),
		);
		expect(error.code).toBe("RESOLVER_PROVIDER_REJECTED");
		expect(error.message).toMatch(/Remediation:/u);
	});
	it("read reports unknown (undefined) for an app FluxOS does not know", async () => {
		expect(
			await resolver().read?.(
				request({ appName: "missingapp" }),
				pactWorld().transport,
			),
		).toBeUndefined();
	});
	it("refuses an app owned by someone else: Flux app names are global", async () => {
		const error = await rejection(
			resolver().reconcile(
				request(),
				pactWorld({ state: "foreign" }).transport,
			),
		);
		expect(error.message).toMatch(/another owner/u);
	});
	it("refuses an image drift: an update needs an owner-signed appupdate", async () => {
		const error = await rejection(
			resolver().reconcile(
				request({
					images: { web: `ghcr.io/hobo/shop@sha256:${"2".repeat(64)}` },
				}),
				pactWorld().transport,
			),
		);
		expect(error.code).toBe("RESOLVER_PROVIDER_REJECTED");
		expect(error.message).toMatch(/appupdate/u);
	});
	it("refuses a desired image that is not digest-pinned (I1: promote, never rebuild)", async () => {
		const world = pactWorld();
		const error = await rejection(
			resolver().reconcile(
				request({ images: { web: "ghcr.io/hobo/shop:latest" } }),
				world.transport,
			),
		);
		expect(error.code).toBe("RESOLVER_PROVIDER_REJECTED");
		expect(world.calls).toHaveLength(0);
	});
	it("refuses a component set that differs from the registered compose", async () => {
		const error = await rejection(
			resolver().reconcile(
				request({ images: { web: IMAGE, worker: IMAGE } }),
				pactWorld().transport,
			),
		);
		expect(error.message).toMatch(/components/u);
	});
	it("omits artifactDigest when several components make it ambiguous", async () => {
		const outcome = await resolver().reconcile(
			request({ images: { web: IMAGE, worker: IMAGE } }),
			pactWorld({ state: "two-components" }).transport,
		);
		expect(outcome.outputs.artifactDigest).toBeUndefined();
		expect(outcome.outputs.componentDigests).toEqual({
			web: DIGEST,
			worker: DIGEST,
		});
	});
	it("treats a non-2xx answer as a provider rejection", async () => {
		const error = await rejection(
			resolver().reconcile(
				request(),
				pactWorld({ faults: [{ at: 0, fault: "server-error" }] }).transport,
			),
		);
		expect(error.message).toMatch(/HTTP 500/u);
	});
	it("treats a malformed specification as RESOLVER_OUTPUT_UNPARSEABLE", async () => {
		const error = await rejection(
			resolver().reconcile(
				request(),
				pactWorld({
					substitutes: { 0: { status: "success", data: { name: "hoboshop" } } },
				}).transport,
			),
		);
		expect(error.code).toBe("RESOLVER_OUTPUT_UNPARSEABLE");
	});
	it("refuses a specification for another app name", async () => {
		const error = await rejection(
			resolver().reconcile(
				request(),
				pactWorld({ substitutes: { 0: spec({ name: "otherapp" }) } }).transport,
			),
		);
		expect(error.code).toBe("RESOLVER_PROVIDER_REJECTED");
	});
	it("refuses an invalid app name before any call", async () => {
		const world = pactWorld();
		await rejection(
			resolver().reconcile(request({ appName: "../admin" }), world.transport),
		);
		expect(world.calls).toHaveLength(0);
	});
	it("refuses desired parameters it does not implement", async () => {
		const error = await rejection(
			resolver().reconcile(
				request({ geolocation: "eu" }),
				pactWorld().transport,
			),
		);
		expect(error.message).toMatch(/desired\.geolocation/u);
	});
	it.each<[string, JsonObject, string]>([
		["an owner that is not an address", { owner: "me" }, "owner's address"],
		["no component images", { images: {} }, "compose component's image"],
		["an invalid component", { images: { "a b": IMAGE } }, "component name"],
		["an image that is not text", { images: { web: 1 } }, "sha256 digest"],
		["no instances", { minInstances: 0 }, "integer from 1 to 1000"],
	])("refuses %s before any call", async (_case, desired, message) => {
		const world = pactWorld();
		const error = await rejection(
			resolver().reconcile(request(desired), world.transport),
		);
		expect(error.message).toContain(message);
		expect(world.calls).toHaveLength(0);
	});
	it("refuses another product and a conflicting identity before any call", async () => {
		const world = pactWorld();
		const named = request();
		const product = await rejection(
			resolver().reconcile(
				{ ...named, ref: { ...named.ref, productId: "flux.orbit-git/v1" } },
				world.transport,
			),
		);
		expect(product.code).toBe("RESOLVER_PRODUCT_UNSUPPORTED");
		const identity = await rejection(
			resolver().reconcile(request({}, "othershop"), world.transport),
		);
		expect(identity.message).toContain("pinned physical identity");
		expect(world.calls).toHaveLength(0);
	});
	it.each<[string, Record<number, JsonValue>]>([
		["an envelope without a status", { 0: { data: {} } }],
		[
			"a component without an image",
			{ 0: spec({ compose: [{ name: "web" }] }) },
		],
		["a location listing that is not a list", { 1: { status: "success" } }],
		[
			"a location without an address",
			{ 1: { status: "success", data: [{ name: "hoboshop" }] } },
		],
	])("treats %s as unparseable", async (_case, substitutes) => {
		const error = await rejection(
			resolver().reconcile(request(), pactWorld({ substitutes }).transport),
		);
		expect(error.code).toBe("RESOLVER_OUTPUT_UNPARSEABLE");
	});
	it("names a lost read as one that is safe to retry", async () => {
		const error = await rejection(
			resolver().reconcile(
				request(),
				pactWorld({ faults: [{ at: 0, fault: "network-error" }] }).transport,
			),
		);
		expect(error.message).toContain("reads are side-effect free");
	});
	it("refuses delete: removal is an owner-signed act or expiry", async () => {
		const world = pactWorld();
		const error = await rejection(
			resolver().delete(request({}, "hoboshop"), world.transport),
		);
		expect(error.code).toBe("RESOLVER_PROVIDER_REJECTED");
		expect(world.mutations()).toBe(0);
	});
	it("emits resolver metrics", async () => {
		const points: ResolverMetricPoint[] = [];
		await fluxResolverRegistry({
			metrics: {
				async metrics(batch) {
					points.push(...batch);
				},
			},
			nowMs: () => 9,
		})
			.get(FLUX_APP_PRODUCT_ID)
			?.reconcile(request(), pactWorld().transport);
		expect(points[0]?.attributes).toMatchObject({
			"hobo.provider.id": "flux",
			"hobo.resolver.action": "adopt",
		});
	});
	it("outputs satisfy #FluxAppOutputs with actual CUE", async () => {
		const outcome = await resolver().reconcile(
			request(),
			pactWorld().transport,
		);
		expect(() =>
			cueVet(
				"app_resolver.cue",
				"#FluxAppOutputs",
				JSON.stringify(outcome.outputs),
			),
		).not.toThrow();
	});
});

describe("Flux traffic profile and coverage (I14)", () => {
	it("preserves its provider ID, parses unchanged, in-process floor only", () => {
		expect(FLUX_TRAFFIC_ROUTING_PROFILE.provider).toBe("flux");
		expect(
			parseTrafficRoutingProviderProfile(
				JSON.parse(JSON.stringify(FLUX_TRAFFIC_ROUTING_PROFILE)),
			),
		).toEqual(FLUX_TRAFFIC_ROUTING_PROFILE);
		expect(
			FLUX_TRAFFIC_ROUTING_PROFILE.offerings.map((entry) => entry.id),
		).toEqual(["inprocess.weighted"]);
		expect(FLUX_TRAFFIC_ROUTING_ABSENT).toHaveLength(16);
	});
	it("a required weighted load balancer is refused (I6)", () => {
		expect(
			matchTrafficRoutingOfferings(FLUX_TRAFFIC_ROUTING_PROFILE, {
				features: ["lb.weighted"],
				negotiation: "require",
			}).kind,
		).toBe("none");
	});
	it("resolves flux.app/v1 and refuses Orbit git mode with a typed reason", () => {
		expect(FLUX_RESOLVED_PRODUCT_IDS).toEqual([FLUX_APP_PRODUCT_ID]);
		expect(FLUX_UNRESOLVED_PRODUCTS.map((entry) => entry.productId)).toEqual([
			"flux.orbit-git/v1",
		]);
		expect(fluxProductRefusal("flux.orbit-git/v1")?.code).toBe(
			"RESOLVER_PRODUCT_UNSUPPORTED",
		);
	});
	it("coverage satisfies #HostingCoverage with actual CUE", () => {
		expect(() =>
			cueVet(
				"hosting_coverage.cue",
				"#HostingCoverage",
				JSON.stringify(FLUX_HOSTING_COVERAGE),
			),
		).not.toThrow();
	});
});

describeResolverConformance("flux", () => {
	const world = pactWorld();
	return {
		registry: fluxResolverRegistry(),
		coverage: FLUX_HOSTING_COVERAGE,
		request: request({}, "hoboshop"),
		transport: world.transport,
		mutations: world.mutations,
	};
});

const live = {
	enabled: process.env.HOBO_FLUX_LIVE,
	appName: process.env.FLUX_LIVE_APP_NAME,
	owner: process.env.FLUX_LIVE_APP_OWNER,
	component: process.env.FLUX_LIVE_COMPONENT,
	image: process.env.FLUX_LIVE_IMAGE,
};
describe.skipIf(
	!(
		live.enabled === "1" &&
		live.appName &&
		live.owner &&
		live.component &&
		live.image
	),
)(
	"Flux live lane (read-only, public API; skipped: set HOBO_FLUX_LIVE=1, FLUX_LIVE_APP_NAME, FLUX_LIVE_APP_OWNER, FLUX_LIVE_COMPONENT, FLUX_LIVE_IMAGE)",
	() => {
		it("observes the named app without mutating anything", async () => {
			const outcome = await fluxResolverRegistry()
				.get(FLUX_APP_PRODUCT_ID)
				?.read?.(
					request({
						appName: String(live.appName),
						owner: String(live.owner),
						images: { [String(live.component)]: String(live.image) },
					}),
					createBoundedFetchTransport({ fetchImpl: globalThis.fetch }),
				);
			expect(outcome?.physicalId).toBe(live.appName);
		});
	},
);
