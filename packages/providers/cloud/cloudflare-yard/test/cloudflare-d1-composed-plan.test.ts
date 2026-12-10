import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Database } from "@alchemy.run/cloudflare/D1/Database";
import { Providers } from "@alchemy.run/cloudflare/Providers";
import { Worker } from "@alchemy.run/cloudflare/Workers/Worker";
import {
	alchemyTarget,
	createAlchemyIacProvider,
	type FinancialPlan,
	mapBindleToAlchemy,
} from "@hobo/iac-alchemy";
import { inMemoryState, Stack } from "alchemy";
import * as Alchemist from "alchemy/Alchemist";
import * as Provider from "alchemy/Provider";
import type { ResourceClass, ResourceLike } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { expect, it } from "vitest";
import {
	cloudflareBindleMappers,
	describeCloudflarePrimitiveSupport,
} from "../src/cloudflare.js";
import { cloudflareD1DocumentMapper } from "../src/cloudflare-d1-document-mapper.js";
import { cloudflareD1DurableQueueMapper } from "../src/cloudflare-d1-queue-mapper.js";
import { cloudflareD1TopicBusMapper } from "../src/cloudflare-d1-topic-bus.js";
import { application } from "./fixtures/cloudflare-d1-worker-composition.js";
import { expectCompleteCloudflarePricing } from "./fixtures/cloudflare-financial-spec.js";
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
				bindingFinancialCoverage: {
					declare: (binding) => ({ ...binding, coverage: "included" }),
					verify: ({ ownerId, bindingId, action, coverage }) =>
						coverage === "included" &&
						action === "create" &&
						ownerId === "web" &&
						["HOBO_RESOURCE_0", "HOBO_RESOURCE_1", "HOBO_RESOURCE_3"].includes(
							bindingId,
						),
				},
				verifyPlan: ({ scope, effects, sourceClaims, bindingCoverage }) =>
					scope.length === 4 &&
					effects.length === 0 &&
					sourceClaims.length === 1 &&
					bindingCoverage.length === 3,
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
		expectCompleteCloudflarePricing(plan, ["dead", "jobs", "records", "web"]);
	} finally {
		if (prior === undefined) delete process.env.ALCHEMY_HOME;
		else process.env.ALCHEMY_HOME = prior;
		rmSync(dir, { recursive: true, force: true });
	}
}, 120_000);
