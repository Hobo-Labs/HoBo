import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "@alchemy.run/cloudflare/D1/Database";
import { Providers } from "@alchemy.run/cloudflare/Providers";
import { inMemoryState, Stack } from "alchemy";
import * as Alchemist from "alchemy/Alchemist";
import * as Provider from "alchemy/Provider";
import type { ResourceClass, ResourceLike } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { expect, it } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import {
	createIacFinancialServices,
	type IacFinancialServicesOptions,
} from "../../../../economics/broker/src/iac-financial-services.js";
import {
	makeScenario,
	perUnitCharge,
	rehashScenario,
	usage,
	workload,
} from "../../../../economics/pricing/test/fixtures.js";
import { mapBindleToAlchemy } from "../src/bindle.js";
import {
	cloudflareD1TopicBusesMapper,
	cloudflareD1TopicBusMapper,
	withCloudflareD1TopicBus,
	withCloudflareD1TopicBuses,
} from "../src/cloudflare-d1-topic-bus.js";
import {
	alchemyTarget,
	createAlchemyIacProvider,
	type FinancialPlan,
} from "../src/index.js";
import { testStateOwnership } from "./route-fixture.js";

function stub<R extends ResourceLike>(resource: ResourceClass<R>) {
	return Provider.succeed(resource, {
		precreate: () => Effect.die(new Error("unexpected provider effect")),
		reconcile: () => Effect.die(new Error("unexpected provider effect")),
		delete: () => Effect.void,
	});
}

it("requires explicit pricing coverage for the mapped D1 durable topic bus", async () => {
	const dir = mkdtempSync(join(tmpdir(), "hobo-queue-plan-"));
	const prior = process.env.ALCHEMY_HOME;
	process.env.ALCHEMY_HOME = join(dir, "auth");
	try {
		const app = bindle("jobs-app", (b) => ({
			orders: b.topic().allow("publish", "subscribe"),
			dead: b.topic().allow("publish", "subscribe"),
		}));
		const program = mapBindleToAlchemy(
			withCloudflareD1TopicBus(app, ["orders", "dead"]),
			{ topic: cloudflareD1TopicBusMapper(["orders", "dead"]) },
			{ assessRequirements: () => ({ status: "supported" }) },
		);
		const providers = Layer.effect(
			Providers,
			Provider.collection([Database]),
		).pipe(Layer.provide(stub(Database)));
		const stack = Stack(
			"Demo",
			{ providers, state: inMemoryState() },
			program.pipe(Effect.map(() => ({}))),
		);
		const observed: FinancialPlan[] = [];
		const provider = createAlchemyIacProvider({
			stack,
			stateOwnership: testStateOwnership,
			runtimeLayer: Alchemist.layer(),
			runtimeDirectory: join(dir, "runtime"),
			target: alchemyTarget({
				targetId: "yard",
				tenantId: "tenant-a",
				stackName: "Demo",
				stage: "test",
				programResourceId: "app",
				sourceDigest: `sha256:${"a".repeat(64)}`,
				inventoryEvidenceRef: "inventory:1",
				resources: [
					{
						resourceId: "dead",
						resourceType: Database.Type,
						providerId: "cloudflare",
						providerAccountRef: "account-a",
						productId: "d1",
					},
				],
			}),
			composite: {
				proofRef: "host:test",
				environmentDigest: `sha256:${"b".repeat(64)}`,
				sourceRequirements: [],
				verifyEnvironment: () => true,
				verifyPlan: ({ scope, effects, sourceClaims }) =>
					scope.length === 1 &&
					effects.length === 0 &&
					sourceClaims.length === 0,
			},
			financial: {
				assess: (inventory) => {
					observed[observed.length] = inventory;
					return { inventory };
				},
				admit: async () => {
					throw new Error("unexpected admission");
				},
				revalidate: () => false,
				uncertain: () => {},
			},
		});
		const preview = await provider.preview({
			programId: "p",
			deploymentId: "d",
			resourceId: "app",
			provider: "cloudflare",
			driver: "external",
			action: "apply",
			stackName: "Demo",
		});
		expect(preview.changes).toBe(1);
		const plan = observed[0];
		if (!plan) throw Error("financial preview missing");
		expect(plan.resources.map((resource) => resource.resourceId)).toEqual([
			"dead",
		]);
		const authority = {} as IacFinancialServicesOptions["authority"];
		const base = {
			authority,
			now: () => "2026-01-02T00:00:00Z",
			verifyLiability: () => false,
			authorize: () => {
				throw Error("unexpected authorization");
			},
			issueLiability: () => {
				throw Error("unexpected liability");
			},
		};
		expect(createIacFinancialServices(base).assess(plan)).toMatchObject({
			quote: { ok: false, code: "PRICING_MODEL_UNAVAILABLE" },
			budget: { evaluation: "not-evaluated" },
			providerCoverage: {
				basis: "declared-inventory",
				providers: [
					{
						providerId: "cloudflare",
						status: "unavailable",
						resources: [{ resourceId: "dead", binding: "unavailable" }],
					},
				],
			},
		});
		expect(
			createIacFinancialServices({
				...base,
				unpriced: {
					authorize: () => {
						throw Error("unexpected authorization");
					},
				},
			}).assess(plan),
		).toMatchObject({
			admissionPath: {
				kind: "unpriced-policy",
				budget: "bypassed-if-authorized",
			},
			budget: { evaluation: "not-evaluated", reservation: "not-created" },
		});
		const scenario = makeScenario({
			charges: [perUnitCharge("runtime", "minute", "0.25")],
			candidate: [workload("agreement-a", [usage("minute", "4", "minute")])],
		});
		const product = scenario.catalog?.products[0];
		const agreement = scenario.state?.agreements[0];
		const candidate = scenario.candidate[0];
		if (!product || !agreement || !candidate)
			throw new Error("pricing fixture missing");
		product.id = "d1";
		product.providerId = "cloudflare";
		agreement.productId = "d1";
		candidate.productRef = "d1";
		rehashScenario(scenario);
		const incomplete = createIacFinancialServices({
			...base,
			unpriced: {
				authorize: () => {
					throw Error("unexpected authorization");
				},
			},
			pricing: { modelId: "terms", revision: "1", scenario, bindings: [] },
		}).assess(plan);
		expect(incomplete).toMatchObject({
			quote: { ok: false, code: "TARGET_PRICING_INCOMPLETE" },
			admissionPath: { kind: "unavailable", code: "TARGET_PRICING_INCOMPLETE" },
		});
		const priced = createIacFinancialServices({
			...base,
			pricing: {
				modelId: "terms",
				revision: "1",
				scenario,
				bindings: [{ resourceId: "dead", candidateIndex: 0 }],
			},
		}).assess(plan);
		expect(priced.quote).toMatchObject({ ok: true });
		expect(priced).toMatchObject({
			quote: { ok: true },
			providerCoverage: {
				basis: "declared-inventory",
				providers: [
					{
						providerId: "cloudflare",
						status: "quoted",
						resources: [{ resourceId: "dead", binding: "declared" }],
					},
				],
			},
			admissionPath: { kind: "bounded-budget", budget: "evaluation-required" },
			budget: { evaluation: "not-evaluated" },
		});
	} finally {
		if (prior === undefined) delete process.env.ALCHEMY_HOME;
		else process.env.ALCHEMY_HOME = prior;
		rmSync(dir, { recursive: true, force: true });
	}
}, 30000);

it("requires pricing for each independently mapped D1 topic bus", async () => {
	const dir = mkdtempSync(join(tmpdir(), "hobo-topic-buses-plan-"));
	const prior = process.env.ALCHEMY_HOME;
	process.env.ALCHEMY_HOME = join(dir, "auth");
	try {
		const app = bindle("shop", (b) => ({
			orders: b.topic(),
			dead: b.topic(),
			alerts: b.topic(),
			discard: b.topic(),
		}));
		const groups = [
			["orders", "dead"],
			["alerts", "discard"],
		] as const;
		const program = mapBindleToAlchemy(
			withCloudflareD1TopicBuses(app, groups),
			{ topic: cloudflareD1TopicBusesMapper(groups) },
			{ assessRequirements: () => ({ status: "supported" }) },
		);
		const providers = Layer.effect(
			Providers,
			Provider.collection([Database]),
		).pipe(Layer.provide(stub(Database)));
		const stack = Stack(
			"Demo",
			{ providers, state: inMemoryState() },
			program.pipe(Effect.map(() => ({}))),
		);
		const observed: FinancialPlan[] = [];
		const provider = createAlchemyIacProvider({
			stack,
			stateOwnership: testStateOwnership,
			runtimeLayer: Alchemist.layer(),
			runtimeDirectory: join(dir, "runtime"),
			target: alchemyTarget({
				targetId: "yard",
				tenantId: "tenant-a",
				stackName: "Demo",
				stage: "test",
				programResourceId: "app",
				sourceDigest: `sha256:${"a".repeat(64)}`,
				inventoryEvidenceRef: "inventory:1",
				resources: ["alerts", "dead"].map((resourceId) => ({
					resourceId,
					resourceType: Database.Type,
					providerId: "cloudflare",
					providerAccountRef: "account-a",
					productId: "d1",
				})),
			}),
			composite: {
				proofRef: "host:test",
				environmentDigest: `sha256:${"b".repeat(64)}`,
				sourceRequirements: [],
				verifyEnvironment: () => true,
				verifyPlan: ({ scope, effects, sourceClaims }) =>
					scope.length === 2 &&
					effects.length === 0 &&
					sourceClaims.length === 0,
			},
			financial: {
				assess: (inventory) => {
					observed.push(inventory);
					return { inventory };
				},
				admit: async () => {
					throw new Error("unexpected admission");
				},
				revalidate: () => false,
				uncertain: () => {},
			},
		});
		const preview = await provider.preview({
			programId: "p",
			deploymentId: "d",
			resourceId: "app",
			provider: "cloudflare",
			driver: "external",
			action: "apply",
			stackName: "Demo",
		});
		expect(preview.changes).toBe(2);
		const plan = observed[0];
		if (!plan) throw new Error("financial preview missing");
		expect(
			plan.resources.map((resource) => resource.resourceId).sort(),
		).toEqual(["alerts", "dead"]);
		const scenario = makeScenario({
			charges: [perUnitCharge("runtime", "minute", "0.25")],
			candidate: [
				workload("agreement-a", [usage("minute", "4", "minute")]),
				workload("agreement-a", [usage("minute", "3", "minute")]),
			],
		});
		const product = scenario.catalog?.products[0];
		const agreement = scenario.state?.agreements[0];
		if (!product || !agreement) throw new Error("pricing fixture missing");
		product.id = "d1";
		product.providerId = "cloudflare";
		agreement.productId = "d1";
		for (const candidate of scenario.candidate) candidate.productRef = "d1";
		rehashScenario(scenario);
		const base = {
			authority: {} as IacFinancialServicesOptions["authority"],
			now: () => "2026-01-02T00:00:00Z",
			verifyLiability: () => false,
			authorize: () => {
				throw Error("unexpected authorization");
			},
			issueLiability: () => {
				throw Error("unexpected liability");
			},
		};
		expect(createIacFinancialServices(base).assess(plan)).toMatchObject({
			quote: { ok: false, code: "PRICING_MODEL_UNAVAILABLE" },
			budget: { evaluation: "not-evaluated" },
		});
		const partial = createIacFinancialServices({
			...base,
			unpriced: {
				authorize: () => {
					throw Error("unexpected authorization");
				},
			},
			pricing: {
				modelId: "terms",
				revision: "1",
				scenario,
				bindings: [{ resourceId: "dead", candidateIndex: 0 }],
			},
		}).assess(plan);
		expect(partial).toMatchObject({
			quote: { ok: false, code: "TARGET_PRICING_INCOMPLETE" },
			admissionPath: { kind: "unavailable", code: "TARGET_PRICING_INCOMPLETE" },
		});
		const full = createIacFinancialServices({
			...base,
			pricing: {
				modelId: "terms",
				revision: "1",
				scenario,
				bindings: [
					{ resourceId: "dead", candidateIndex: 0 },
					{ resourceId: "alerts", candidateIndex: 1 },
				],
			},
		}).assess(plan);
		expect(full).toMatchObject({
			quote: { ok: true },
			admissionPath: { kind: "bounded-budget", budget: "evaluation-required" },
			budget: { evaluation: "not-evaluated" },
		});
	} finally {
		if (prior === undefined) delete process.env.ALCHEMY_HOME;
		else process.env.ALCHEMY_HOME = prior;
		rmSync(dir, { recursive: true, force: true });
	}
}, 30000);
