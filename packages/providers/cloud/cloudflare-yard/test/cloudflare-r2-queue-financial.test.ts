import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Database } from "@alchemy.run/cloudflare/D1/Database";
import { Providers } from "@alchemy.run/cloudflare/Providers";
import { Bucket } from "@alchemy.run/cloudflare/R2/Bucket";
import { Worker } from "@alchemy.run/cloudflare/Workers/Worker";
import {
	alchemyTarget,
	createAlchemyIacProvider,
	type FinancialPlan,
	mapBindleToAlchemy,
	type ObservedFinancialBinding,
} from "@hobo/iac-alchemy";
import { inMemoryState, Stack } from "alchemy";
import * as Alchemist from "alchemy/Alchemist";
import * as Provider from "alchemy/Provider";
import type { ResourceClass, ResourceLike } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { expect, it } from "vitest";
import { cloudflareD1DurableQueueMapper } from "../src/cloudflare-d1-queue-mapper.js";
import {
	cloudflareNativeR2BindleMappers,
	cloudflareR2BucketClaim,
	cloudflareR2ProxySource,
} from "../src/cloudflare-native-r2.js";
import { expectCompleteCloudflarePricing } from "./fixtures/cloudflare-financial-spec.js";
import { application } from "./fixtures/cloudflare-r2-queue-app.js";
import { testStateOwnership } from "./route-fixture.js";

function stub<R extends ResourceLike>(resource: ResourceClass<R>) {
	return Provider.succeed(resource, {
		precreate: () => Effect.die(new Error("unexpected provider effect")),
		reconcile: () => Effect.die(new Error("unexpected provider effect")),
		delete: () => Effect.void,
	});
}

it("requires pricing for the mapped R2 bucket, proxy, D1 queue, and application Worker", async () => {
	const dir = mkdtempSync(join(tmpdir(), "hobo-composed-plan-"));
	const prior = process.env.ALCHEMY_HOME;
	process.env.ALCHEMY_HOME = join(dir, "auth");
	try {
		const main = fileURLToPath(
			new URL("./fixtures/cloudflare-r2-queue-app.ts", import.meta.url),
		);
		const source = {
			resourceId: "web",
			resourceType: Worker.Type,
			bindleName: "shop",
			applicationName: "web",
			sourceKind: "worker",
			sourcePath: main,
		};
		const grant = {
			grantEpoch: `sha256:${"1".repeat(64)}`,
			bucketEpoch: `sha256:${"2".repeat(64)}`,
			allow: ["read"],
		};
		const proxy = cloudflareR2ProxySource("shop", "assets", grant);
		const bucket = cloudflareR2BucketClaim("shop", "assets", grant.bucketEpoch);
		const resourceIds = [bucket.resourceId, proxy.resourceId, "jobs", "web"];
		const program = mapBindleToAlchemy(
			application,
			{
				...cloudflareNativeR2BindleMappers({
					workerModules: { web: main },
					sourceFence: {
						sourceDigest: `sha256:${"a".repeat(64)}`,
						environmentDigest: `sha256:${"b".repeat(64)}`,
						proofRef: "host:test",
						verify: () => true,
					},
					verifyBucket: () => true,
					verifyGrant: () => true,
				}),
				queue: cloudflareD1DurableQueueMapper(),
			},
			{ assessRequirements: () => ({ status: "supported" as const }) },
		);
		const workerProvider = stub(Worker as never);
		const providers = Layer.effect(
			Providers,
			Provider.collection([Database, Bucket, Worker]),
		).pipe(
			Layer.provide(
				Layer.mergeAll(stub(Database), stub(Bucket), workerProvider),
			),
		);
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
				resources: resourceIds.map((resourceId) => ({
					resourceId,
					resourceType:
						resourceId === bucket.resourceId
							? Bucket.Type
							: resourceId === "jobs"
								? Database.Type
								: Worker.Type,
					providerId: "cloudflare",
					providerAccountRef: "account-a",
					productId: "synthetic",
				})),
			}),
			composite: {
				proofRef: "host:test",
				environmentDigest: `sha256:${"b".repeat(64)}`,
				sourceRequirements: [source, proxy],
				verifyEnvironment: () => true,
				bindingFinancialCoverage: {
					declare: (binding: ObservedFinancialBinding) => ({
						...binding,
						coverage: "included",
					}),
					verify: ({ ownerId, bindingId, action, coverage }) =>
						coverage === "included" &&
						action === "create" &&
						((ownerId === proxy.resourceId &&
							["HOBO_R2_ALLOW", "HOBO_R2_BUCKET"].includes(bindingId)) ||
							(ownerId === "web" &&
								["HOBO_RESOURCE_0", "HOBO_RESOURCE_1"].includes(bindingId))),
				},
				verifyPlan: ({ scope, effects, sourceClaims, bindingCoverage }) =>
					scope.length === 4 &&
					effects.length === 1 &&
					effects[0]?.kind === "expression" &&
					effects[0]?.type === "ApplyExpr" &&
					sourceClaims.length === 2 &&
					bindingCoverage.length === 4,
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
		).toEqual([...resourceIds].sort());
		expectCompleteCloudflarePricing(plan, resourceIds);
	} finally {
		if (prior === undefined) delete process.env.ALCHEMY_HOME;
		else process.env.ALCHEMY_HOME = prior;
		rmSync(dir, { recursive: true, force: true });
	}
}, 120_000);
