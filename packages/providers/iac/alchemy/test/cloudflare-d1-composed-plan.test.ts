import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Database } from "@alchemy.run/cloudflare/D1/Database";
import { Providers } from "@alchemy.run/cloudflare/Providers";
import { Worker } from "@alchemy.run/cloudflare/Workers/Worker";
import { inMemoryState, Stack } from "alchemy";
import * as Alchemist from "alchemy/Alchemist";
import * as Provider from "alchemy/Provider";
import type { ResourceClass, ResourceLike } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { expect, it } from "vitest";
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
import { cloudflareD1DocumentMapper } from "../src/cloudflare-d1-document-mapper.js";
import { cloudflareD1DurableQueueMapper } from "../src/cloudflare-d1-queue-mapper.js";
import { cloudflareD1TopicBusMapper } from "../src/cloudflare-d1-topic-bus.js";
import {
	cloudflareBindleMappers,
	describeCloudflarePrimitiveSupport,
} from "../src/cloudflare.js";
import {
	alchemyTarget,
	createAlchemyIacProvider,
	type FinancialPlan,
} from "../src/index.js";
import { application } from "./fixtures/cloudflare-d1-worker-composition.js";
import { testStateOwnership } from "./route-fixture.js";

function stub<R extends ResourceLike>(resource: ResourceClass<R>) {
	return Provider.succeed(resource, {
		precreate: () => Effect.die(new Error("unexpected provider effect")),
		reconcile: () => Effect.die(new Error("unexpected provider effect")),
		delete: () => Effect.void,
	});
}

it("reports the selected D1 operations and their host and budget limits", () => {
	const report = describeCloudflarePrimitiveSupport(
		[
			{ factory: "queue", allowVerbs: ["enqueue", "dequeue"] },
			{ factory: "topic", allowVerbs: ["publish", "subscribe"] },
			{ factory: "data", allowVerbs: ["read", "write", "query", "admin"] },
		],
		{
			queue: cloudflareD1DurableQueueMapper(),
			topic: cloudflareD1TopicBusMapper(["dead", "orders"]),
			data: cloudflareD1DocumentMapper(),
		},
	);
	for (const row of report) {
		expect(row).toMatchObject({
			status: "partial",
			resourceTypes: ["Cloudflare.D1Database"],
		});
		expect(row.reason).toContain("host");
		expect(row.reason).toContain("budget admission");
	}
	expect(
		report.find((row) => row.kind === "data")?.unsupportedOperations,
	).toEqual(["query", "admin"]);
	expect(
		report.find((row) => row.kind === "topic")?.supportedOperations,
	).toEqual(["publish", "subscribe"]);
	expect(
		report.find((row) => row.kind === "queue")?.supportedOperations,
	).toEqual(["enqueue", "dequeue"]);
});

it("requires pricing for every physical resource in a composed Worker", async () => {
	const dir = mkdtempSync(join(tmpdir(), "hobo-composed-plan-"));
	const prior = process.env.ALCHEMY_HOME;
	process.env.ALCHEMY_HOME = join(dir, "auth");
	try {
		const main = fileURLToPath(
			new URL(
				"./fixtures/cloudflare-d1-worker-composition.ts",
				import.meta.url,
			),
		);
		const source = {
			resourceId: "web",
			resourceType: Worker.Type,
			bindleName: "shop",
			applicationName: "web",
			sourceKind: "worker",
			sourcePath: main,
		};
		const program = mapBindleToAlchemy(
			application,
			{
				...cloudflareBindleMappers({
					workerModules: { web: main },
					sourceFence: {
						sourceDigest: `sha256:${"a".repeat(64)}`,
						environmentDigest: `sha256:${"b".repeat(64)}`,
						proofRef: "host:test",
						verify: () => true,
					},
				}),
				queue: cloudflareD1DurableQueueMapper(),
				topic: cloudflareD1TopicBusMapper(["dead", "orders"]),
				data: cloudflareD1DocumentMapper(),
			},
			{ assessRequirements: () => ({ status: "supported" as const }) },
		);
		const workerProvider = stub(Worker as never);
		const providers = Layer.effect(
			Providers,
			Provider.collection([Database, Worker]),
		).pipe(Layer.provide(Layer.mergeAll(stub(Database), workerProvider)));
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
				resources: ["dead", "jobs", "records", "web"].map((resourceId) => ({
					resourceId,
					resourceType: resourceId === "web" ? Worker.Type : Database.Type,
					providerId: "cloudflare",
					providerAccountRef: "account-a",
					productId: "synthetic",
				})),
			}),
			composite: {
				proofRef: "host:test",
				environmentDigest: `sha256:${"b".repeat(64)}`,
				sourceRequirements: [source],
				verifyEnvironment: () => true,
				verifyPlan: ({ scope, effects, sourceClaims }) =>
					scope.length === 4 &&
					effects.length === 0 &&
					sourceClaims.length === 1,
			},
			financial: {
				assess: (inventory) => {
					observed.push(inventory);
					return { inventory };
				},
				admit: async () => {
					throw Error("unexpected admission");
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
		expect(preview.changes).toBe(4);
		const plan = observed[0];
		if (!plan) throw Error("financial preview missing");
		expect(
			plan.resources.map((resource) => resource.resourceId).sort(),
		).toEqual(["dead", "jobs", "records", "web"]);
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
		const unpriced = {
			authorize: () => {
				throw Error("unexpected authorization");
			},
		};
		expect(
			createIacFinancialServices({ ...base, unpriced }).assess(plan),
		).toMatchObject({
			admissionPath: {
				kind: "unpriced-policy",
				budget: "bypassed-if-authorized",
			},
			budget: { evaluation: "not-evaluated", reservation: "not-created" },
		});
		const scenario = makeScenario({
			charges: [perUnitCharge("runtime", "minute", "0.25")],
			candidate: Array.from({ length: 4 }, () =>
				workload("agreement-a", [usage("minute", "4", "minute")]),
			),
		});
		const product = scenario.catalog?.products[0],
			agreement = scenario.state?.agreements[0];
		if (!product || !agreement) throw Error("pricing fixture missing");
		product.id = "synthetic";
		product.providerId = "cloudflare";
		agreement.productId = "synthetic";
		for (const candidate of scenario.candidate)
			candidate.productRef = "synthetic";
		rehashScenario(scenario);
		const bindings = ["dead", "jobs", "records", "web"].map(
			(resourceId, candidateIndex) => ({ resourceId, candidateIndex }),
		);
		const pricing = { modelId: "terms", revision: "1", scenario, bindings };
		for (let missing = 0; missing < bindings.length; missing++) {
			const partial = createIacFinancialServices({
				...base,
				unpriced,
				pricing: {
					...pricing,
					bindings: bindings.filter((_, index) => index !== missing),
				},
			}).assess(plan);
			expect(partial).toMatchObject({
				quote: { ok: false, code: "TARGET_PRICING_INCOMPLETE" },
				admissionPath: {
					kind: "unavailable",
					code: "TARGET_PRICING_INCOMPLETE",
				},
			});
		}
		expect(
			createIacFinancialServices({ ...base, pricing }).assess(plan),
		).toMatchObject({
			quote: { ok: true },
			admissionPath: { kind: "bounded-budget", budget: "evaluation-required" },
			budget: { evaluation: "not-evaluated" },
		});
	} finally {
		if (prior === undefined) delete process.env.ALCHEMY_HOME;
		else process.env.ALCHEMY_HOME = prior;
		rmSync(dir, { recursive: true, force: true });
	}
}, 120_000);
