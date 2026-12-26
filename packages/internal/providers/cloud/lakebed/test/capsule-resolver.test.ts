/**
 * Lakebed coverage: I14 realization path (capsule resolver
 * over the lakebed-deploy driver seam) + traffic profile, typed refusals,
 * telemetry and resolver conformance on fixtures.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
	matchTrafficRoutingOfferings,
	parseResolveRequest,
	parseTrafficRoutingProviderProfile,
	type ResolveRequest,
	ResolverError,
} from "@hobo/core";
import { describeResolverConformance } from "@hobo/testing-conformance/cloud";
import { parsePactDocument } from "@hobo/testing-contract-harness";
import {
	type PactLifecycle,
	type PactWorld,
	pactBackedTransport,
} from "@hobo/testing-core";
import { afterEach, describe, expect, it } from "vitest";
import {
	createLakebedResolvers,
	type DriverProgram,
	LAKEBED_CAPSULE_PRODUCT_ID,
	LAKEBED_HOSTING_COVERAGE,
	LAKEBED_RESOLVED_PRODUCT_IDS,
	LAKEBED_TRAFFIC_ROUTING_ABSENT,
	LAKEBED_TRAFFIC_ROUTING_PROFILE,
	LAKEBED_UNRESOLVED_PRODUCTS,
	type LakebedCapsuleRecord,
	type LakebedDeployHost,
	lakebedProductRefusal,
	lakebedResolverRegistry,
	RESOLVER_DURATION_METRIC,
	RESOLVER_OPERATIONS_METRIC,
	type ResolverMetricPoint,
} from "../src/index.js";
import type { JsonObject, JsonValue } from "../src/json.js";
import { cueVet } from "./support/cue-vet.js";

const DIGEST = `sha256:${"a".repeat(64)}`;
const OTHER_DIGEST = `sha256:${"b".repeat(64)}`;
const TOKEN = "lakebed-deploy-token-material";
const CREDENTIAL_REF = "vault://lakebed/deploy";
const URL_OK = "https://shop-prod.lakebed.app";

const PROBE_PACT_PATH = fileURLToPath(
	new URL(
		"../contracts/provider-lakebed-capsule-probe.pact.json",
		import.meta.url,
	),
);
const PROBE_PACT = parsePactDocument(
	JSON.parse(readFileSync(PROBE_PACT_PATH, "utf8")),
	PROBE_PACT_PATH,
);

type CapsuleServing = "serving" | "starting";

function probeLifecycle(initial: CapsuleServing): PactLifecycle {
	return {
		initial,
		created: "serving",
		creates: [],
		answers: {
			serving: {},
			starting: { "GET /": "probe a capsule that is not serving yet" },
		},
		transitions: {},
	};
}

const worlds: PactWorld[] = [];
afterEach(() => {
	for (const finished of worlds.splice(0)) {
		expect(finished.countUnmatched()).toBe(0);
		expect(finished.fidelityViolations()).toEqual([]);
	}
});

function world(
	initial?: LakebedCapsuleRecord,
	options: { readonly capsule?: CapsuleServing } = {},
) {
	let record = initial;
	const deployed: { program: DriverProgram; token: string }[] = [];
	const retired: string[] = [];
	const tokensSeen: string[] = [];
	const host: LakebedDeployHost = {
		async deploy(input) {
			tokensSeen.push(input.token);
			deployed.push({ program: input.program, token: input.token });
			record = {
				state: "live",
				deploymentId: input.program.deploymentId,
				url: URL_OK,
				artifactDigest: input.artifactDigest,
			};
			return { deploymentId: input.program.deploymentId };
		},
		async describe(input) {
			tokensSeen.push(input.token);
			return record;
		},
		async retire(input) {
			tokensSeen.push(input.token);
			retired.push(input.deploymentId);
			record = { state: "retired", deploymentId: input.deploymentId };
		},
	};
	const probe = pactBackedTransport(PROBE_PACT, {
		lifecycle: probeLifecycle(options.capsule ?? "serving"),
	});
	worlds.push(probe);
	return {
		host,
		transport: probe.transport,
		probe,
		deployed,
		retired,
		tokensSeen,
		mutations: () => deployed.length + retired.length,
		set(next: LakebedCapsuleRecord | undefined) {
			record = next;
		},
	};
}

const resolveCredential = async (ref: string) => {
	if (ref !== CREDENTIAL_REF) throw new Error("unexpected credential ref");
	return TOKEN;
};

function request(
	overrides: Partial<ResolveRequest["desired"]> = {},
	physicalId?: string,
): ResolveRequest {
	const ref = {
		slot: "service" as const,
		productId: LAKEBED_CAPSULE_PRODUCT_ID,
		logicalId: "shop",
	};
	return {
		ref: physicalId === undefined ? ref : { ...ref, physicalId },
		desired: {
			deploymentId: "shop-prod",
			artifactDigest: DIGEST,
			...overrides,
		},
		credentialRef: CREDENTIAL_REF,
	};
}

const LIVE: LakebedCapsuleRecord = {
	state: "live",
	deploymentId: "shop-prod",
	url: URL_OK,
	artifactDigest: DIGEST,
};

function resolver(fx: ReturnType<typeof world>) {
	const found = lakebedResolverRegistry({
		host: fx.host,
		resolveCredential,
	}).get(LAKEBED_CAPSULE_PRODUCT_ID);
	if (!found) throw new Error("capsule resolver missing");
	return found;
}

describe("Lakebed traffic routing profile (I14, ADR-0144)", () => {
	it("keeps the core lakebed kind and parses unchanged at the core boundary", () => {
		expect(LAKEBED_TRAFFIC_ROUTING_PROFILE.provider).toBe("lakebed");
		expect(
			parseTrafficRoutingProviderProfile(
				JSON.parse(JSON.stringify(LAKEBED_TRAFFIC_ROUTING_PROFILE)),
			),
		).toEqual(LAKEBED_TRAFFIC_ROUTING_PROFILE);
	});
	it("declares in-process weights and the deploy-time route bind; every other offering is absent with a reason", () => {
		expect(LAKEBED_HOSTING_COVERAGE.traffic.offerings).toEqual([
			"inprocess.weighted",
			"driver.route-bind",
		]);
		expect(LAKEBED_TRAFFIC_ROUTING_ABSENT).toHaveLength(15);
		for (const entry of LAKEBED_TRAFFIC_ROUTING_ABSENT)
			expect(entry.reason.trim()).not.toBe("");
	});
	it("a required edge canary is refused, never faked (I6)", () => {
		expect(
			matchTrafficRoutingOfferings(LAKEBED_TRAFFIC_ROUTING_PROFILE, {
				features: ["edge.canary"],
				negotiation: "require",
			}).kind,
		).toBe("none");
	});
});

describe("Lakebed hosting coverage document (I14)", () => {
	it("resolves the capsule and refuses every other catalogued product with a remediation", () => {
		expect(LAKEBED_RESOLVED_PRODUCT_IDS).toEqual([LAKEBED_CAPSULE_PRODUCT_ID]);
		expect(LAKEBED_UNRESOLVED_PRODUCTS.map((entry) => entry.productId)).toEqual(
			[
				"lakebed.capsule-kv/v1",
				"lakebed.file-store/v1",
				"lakebed.reactive-db/v1",
				"lakebed.traffic-route/v1",
			],
		);
		const refusal = lakebedProductRefusal("lakebed.capsule-kv/v1");
		expect(refusal).toBeInstanceOf(ResolverError);
		expect(refusal?.code).toBe("RESOLVER_PRODUCT_UNSUPPORTED");
		expect(refusal?.message).toContain("Remediation:");
		expect(lakebedProductRefusal(LAKEBED_CAPSULE_PRODUCT_ID)).toBeUndefined();
	});
	it("serializes to a record the CUE #HostingCoverage constraint accepts", () => {
		cueVet(
			"hosting_coverage.cue",
			"#HostingCoverage",
			JSON.stringify(LAKEBED_HOSTING_COVERAGE),
		);
	});
	it("constrains the driver host's capsule record in CUE as the resolver parses it", () => {
		cueVet(
			"hosting_coverage.cue",
			"#LakebedCapsuleRecord",
			JSON.stringify(LIVE),
		);
		expect(() =>
			cueVet(
				"hosting_coverage.cue",
				"#LakebedCapsuleRecord",
				JSON.stringify({ ...LIVE, url: "https://shop.example.com" }),
			),
		).toThrow();
	});
	it("is deep-frozen", () => {
		expect(Object.isFrozen(LAKEBED_HOSTING_COVERAGE)).toBe(true);
		expect(Object.isFrozen(LAKEBED_HOSTING_COVERAGE.traffic.absent)).toBe(true);
	});
});

describeResolverConformance("lakebed.capsule/v1", () => {
	const fx = world(LIVE);
	return {
		registry: lakebedResolverRegistry({ host: fx.host, resolveCredential }),
		coverage: LAKEBED_HOSTING_COVERAGE,
		request: request({}, "shop-prod"),
		transport: fx.transport,
		mutations: fx.mutations,
		secret: TOKEN,
	};
});

describe("Lakebed capsule resolver", () => {
	it("creates a capsule through one lakebed-deploy driver program and observes readiness", async () => {
		const fx = world();
		const outcome = await resolver(fx).reconcile(request(), fx.transport);
		expect(outcome.action).toBe("create");
		expect(outcome.physicalId).toBe("shop-prod");
		expect(outcome.outputs.ready).toBe(true);
		expect(outcome.outputs.servingEndpoint).toBe(URL_OK);
		expect(fx.deployed).toHaveLength(1);
		const program = fx.deployed[0]?.program;
		expect(program?.driver).toBe("lakebed-deploy");
		expect(program?.resources.map((entry) => entry.type)).toEqual([
			"lakebed:capsule",
		]);
		expect(outcome.outputs.capsuleUrl).toBe(URL_OK);
		expect(fx.probe.calls.map((call) => `${call.method} ${call.path}`)).toEqual(
			["GET /"],
		);
	});

	it("realizes declared kv, file-store and reactive-db resources inside the same capsule program", async () => {
		const fx = world();
		await resolver(fx).reconcile(
			request({
				resources: [
					{ name: "web", port: "compute" },
					{ name: "cart", port: "kv" },
					{ name: "uploads", port: "objectStore" },
					{ name: "orders", port: "database" },
				],
			}),
			fx.transport,
		);
		expect(
			fx.deployed[0]?.program.resources.map((entry) => entry.type),
		).toEqual([
			"lakebed:capsule",
			"lakebed:capsule-kv",
			"lakebed:file-store",
			"lakebed:reactive-db",
		]);
	});

	it("refuses a port the Capsule runtime cannot host (I6)", async () => {
		const fx = world();
		await expect(
			resolver(fx).reconcile(
				request({ resources: [{ name: "jobs", port: "queue" }] }),
				fx.transport,
			),
		).rejects.toMatchObject({ code: "RESOLVER_PROVIDER_REJECTED" });
		expect(fx.deployed).toHaveLength(0);
	});

	const compute = { name: "app", port: "compute" };
	const REFUSED_DESIRED: readonly (readonly [string, JsonObject, RegExp])[] = [
		["no resources", { resources: [] }, /must list 1 to 32/u],
		["a resource list that is not one", { resources: "app" }, /must list/u],
		["a resource that is not an object", { resources: ["app"] }, /not an obj/u],
		[
			"an unknown resource key",
			{ resources: [{ ...compute, replicas: 2 }] },
			/\[0\]\.replicas is not implemented/u,
		],
		[
			"a resource name a capsule cannot carry",
			{ resources: [{ ...compute, name: "../app" }] },
			/name is invalid or repeated/u,
		],
		[
			"a repeated resource name",
			{ resources: [compute, { name: "app", port: "kv" }] },
			/\[1\]\.name is invalid or repeated/u,
		],
		[
			"dependencies that are not names",
			{ resources: [{ ...compute, deps: [1] }] },
			/deps must be names/u,
		],
		[
			"a dependency on an undeclared resource",
			{ resources: [{ ...compute, deps: ["cache"] }] },
			/app depends on unknown cache/u,
		],
		[
			"resources that do not start with compute",
			{ resources: [{ name: "cache", port: "kv" }, compute] },
			/must start with the compute capsule/u,
		],
		[
			"a malformed deployment id",
			{ deploymentId: "Shop_Prod" },
			/not a valid deployment id/u,
		],
		[
			"an artifact named by tag",
			{ artifactDigest: "shop:latest" },
			/sha256 content address/u,
		],
	];
	it.each(REFUSED_DESIRED)(
		"refuses %s before any deploy",
		async (_label, desired, message) => {
			const fx = world();
			const reconciled = resolver(fx).reconcile(request(desired), fx.transport);
			await expect(reconciled).rejects.toMatchObject({
				code: "RESOLVER_PROVIDER_REJECTED",
			});
			await expect(reconciled).rejects.toThrow(message);
			expect(fx.tokensSeen).toEqual([]);
		},
	);

	it("refuses a deployment id that is not the pinned one", async () => {
		const fx = world(LIVE);
		await expect(
			resolver(fx).reconcile(request({}, "shop-staging"), fx.transport),
		).rejects.toThrow(/conflicts with its pinned physical identity/u);
		expect(fx.mutations()).toBe(0);
	});

	it("hands the deploy token to the driver host only, never to outcomes or errors (I9)", async () => {
		const fx = world();
		const outcome = await resolver(fx).reconcile(request(), fx.transport);
		expect(fx.tokensSeen.every((token) => token === TOKEN)).toBe(true);
		expect(JSON.stringify(outcome)).not.toContain(TOKEN);
		fx.set({ ...LIVE, url: "https://evil.example.com" });
		const failure = await resolver(fx)
			.read?.(request({}, "shop-prod"), fx.transport)
			.then(
				() => undefined,
				(error: Error) => error,
			);
		expect(failure).toBeInstanceOf(ResolverError);
		expect(failure?.message ?? "").not.toContain(TOKEN);
	});

	it("refuses an unresolvable credential with RESOLVER_CREDENTIAL_MISSING", async () => {
		const fx = world();
		const registry = lakebedResolverRegistry({
			host: fx.host,
			resolveCredential: async () => {
				throw new Error("vault sealed");
			},
		});
		await expect(
			registry
				.get(LAKEBED_CAPSULE_PRODUCT_ID)
				?.reconcile(request(), fx.transport),
		).rejects.toMatchObject({ code: "RESOLVER_CREDENTIAL_MISSING" });
	});

	it("reports not-ready when the capsule probe fails: readiness is observed, never assumed (I5)", async () => {
		const fx = world(LIVE, { capsule: "starting" });
		const outcome = await resolver(fx).reconcile(
			request({}, "shop-prod"),
			fx.transport,
		);
		expect(outcome.action).toBe("noop");
		expect(outcome.outputs.ready).toBe(false);
		expect(outcome.outputs.servingEndpoint).toBeUndefined();
		expect(outcome.diagnostics.join(" ")).toContain("HTTP 503");
	});

	it("reports a probe the pact does not record as a fidelity violation", async () => {
		const probe = pactBackedTransport(PROBE_PACT, {
			lifecycle: probeLifecycle("serving"),
		});
		await probe.transport({
			method: "GET",
			url: URL_OK,
			headers: { accept: "text/html" },
			timeoutMs: 1_000,
			maxResponseBytes: 1_024,
		});
		expect(
			probe.fidelityViolations().map((violation) => violation.kind),
		).toEqual(["header-mismatch"]);
	});

	it("refuses an in-place artifact change; a new version goes to a new deployment id", async () => {
		const fx = world(LIVE);
		await expect(
			resolver(fx).reconcile(
				request({ artifactDigest: OTHER_DIGEST }, "shop-prod"),
				fx.transport,
			),
		).rejects.toThrow(/new deployment id/u);
		expect(fx.mutations()).toBe(0);
	});

	it("never resurrects a retired capsule", async () => {
		const fx = world({ state: "retired", deploymentId: "shop-prod" });
		await expect(
			resolver(fx).reconcile(request({}, "shop-prod"), fx.transport),
		).rejects.toMatchObject({ code: "RESOLVER_PROVIDER_REJECTED" });
	});

	it.each<readonly [string, LakebedCapsuleRecord, RegExp]>([
		[
			"a non-Lakebed endpoint",
			{ ...LIVE, url: "http://shop.lakebed.app:8080" },
			/outside https/u,
		],
		["a malformed URL", { ...LIVE, url: "shop" }, /URL is malformed/u],
		[
			"another deployment's record",
			{ ...LIVE, deploymentId: "shop-staging" },
			/described another deployment/u,
		],
		[
			"an artifact that is not a content address",
			{ ...LIVE, artifactDigest: "latest" },
			/not a content address/u,
		],
	])("refuses a host answer with %s", async (_label, record, message) => {
		const fx = world(record);
		const read = resolver(fx).read?.(request({}, "shop-prod"), fx.transport);
		await expect(read).rejects.toMatchObject({
			code: "RESOLVER_OUTPUT_UNPARSEABLE",
		});
		await expect(read).rejects.toThrow(message);
	});

	it("deletes by retiring and confirms the retirement by observation", async () => {
		const fx = world(LIVE);
		await resolver(fx).delete(request({}, "shop-prod"), fx.transport);
		expect(fx.retired).toEqual(["shop-prod"]);
		const read = await resolver(fx).read?.(
			request({}, "shop-prod"),
			fx.transport,
		);
		expect(read?.outputs.retirementConfirmed).toBe(true);
	});

	it("refuses a delete the host does not confirm", async () => {
		const fx = world(LIVE);
		const stubborn: LakebedDeployHost = {
			...fx.host,
			async retire() {},
		};
		const registry = lakebedResolverRegistry({
			host: stubborn,
			resolveCredential,
		});
		await expect(
			registry
				.get(LAKEBED_CAPSULE_PRODUCT_ID)
				?.delete(request({}, "shop-prod"), fx.transport),
		).rejects.toThrow(/not confirmed/u);
	});

	it("refuses another product id and undeclared desired keys", async () => {
		const fx = world();
		const capsule = resolver(fx);
		await expect(
			capsule.reconcile(
				{
					...request(),
					ref: { ...request().ref, productId: "lakebed.capsule-kv/v1" },
				},
				fx.transport,
			),
		).rejects.toMatchObject({ code: "RESOLVER_PRODUCT_UNSUPPORTED" });
		await expect(
			capsule.reconcile(request({ replicas: 3 }), fx.transport),
		).rejects.toMatchObject({ code: "RESOLVER_PROVIDER_REJECTED" });
	});

	it("refuses construction without a real driver host", () => {
		expect(() =>
			createLakebedResolvers({
				// SAFETY: deliberately malformed host to exercise the guard.
				host: {} as LakebedDeployHost,
				resolveCredential,
			}),
		).toThrow(ResolverError);
	});
});

describe("Lakebed resolver telemetry", () => {
	it("emits operation and duration metrics with an injected clock", async () => {
		const fx = world(LIVE);
		const points: ResolverMetricPoint[] = [];
		let now = 1_000;
		const registry = lakebedResolverRegistry({
			host: fx.host,
			resolveCredential,
			metrics: {
				async metrics(batch) {
					points.push(...batch);
				},
			},
			nowMs: () => (now += 5),
		});
		await registry
			.get(LAKEBED_CAPSULE_PRODUCT_ID)
			?.reconcile(request({}, "shop-prod"), fx.transport);
		expect(points.map((point) => point.name)).toEqual([
			RESOLVER_OPERATIONS_METRIC,
			RESOLVER_DURATION_METRIC,
		]);
		expect(points[0]?.attributes["hobo.provider.id"]).toBe("lakebed");
		expect(points[0]?.attributes["hobo.resolver.action"]).toBe("noop");
	});
	it("refuses a metric sink without an injected clock (I8)", () => {
		const fx = world();
		expect(() =>
			lakebedResolverRegistry({
				host: fx.host,
				resolveCredential,
				metrics: { metrics: async () => {} },
			}),
		).toThrow(ResolverError);
	});
});

interface PactInteraction {
	readonly providerState: string;
	readonly request: {
		readonly path: string;
		readonly body: JsonObject;
	};
	readonly response: { readonly body: JsonValue };
}

describe("PACT: capsule resolver and lakebed-deploy driver host", () => {
	// SAFETY: the pact file is a checked-in fixture with the PactInteraction shape.
	const pact = JSON.parse(
		readFileSync(
			new URL(
				"../contracts/provider-lakebed-deploy-host.pact.json",
				import.meta.url,
			),
			"utf8",
		),
	) as { readonly interactions: readonly PactInteraction[] };
	function interaction(path: string, state: string): PactInteraction {
		const found = pact.interactions.find(
			(entry) => entry.request.path === path && entry.providerState === state,
		);
		if (!found) throw new Error(`pact has no ${path} for ${state}`);
		return found;
	}

	it("drives create, describe and retire exactly as the recorded interactions", async () => {
		let state = "Lakebed has never seen shop-prod";
		const host: LakebedDeployHost = {
			async deploy(input) {
				const recorded = interaction("/deploy", state);
				expect(input.artifactDigest).toBe(recorded.request.body.artifactDigest);
				expect(input.ownerMark).toBe(recorded.request.body.ownerMark);
				// SAFETY: the recorded /deploy body carries the program object.
				const program = recorded.request.body.program as JsonObject;
				expect(input.program).toMatchObject(program);
				state = "shop-prod is live";
				// SAFETY: recorded pact response for /deploy.
				return recorded.response.body as { deploymentId: string };
			},
			async describe(input) {
				const recorded = interaction("/describe", state);
				expect(input).toMatchObject(recorded.request.body);
				// SAFETY: recorded pact response; the resolver parses it.
				return (recorded.response.body ?? undefined) as
					| LakebedCapsuleRecord
					| undefined;
			},
			async retire(input) {
				const recorded = interaction("/retire", state);
				expect(input).toMatchObject(recorded.request.body);
				state = "shop-prod was retired";
			},
		};
		const capsule = lakebedResolverRegistry({
			host,
			resolveCredential,
		}).get(LAKEBED_CAPSULE_PRODUCT_ID);
		const fx = world();
		const { ref, desired, credentialRef } = request();
		const owned = parseResolveRequest({
			ref: { ...ref },
			desired,
			credentialRef,
			owner: `sha256:${"a1".repeat(32)}`,
		});
		const created = await capsule?.reconcile(owned, fx.transport);
		expect(created?.action).toBe("create");
		await capsule?.delete(owned, fx.transport);
		const read = await capsule?.read?.(owned, fx.transport);
		expect(read?.outputs.lifecycleStatus).toBe("absent");
	});
});
