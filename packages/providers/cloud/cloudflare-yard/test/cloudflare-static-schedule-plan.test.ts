import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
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
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { expect, it } from "vitest";
import { cloudflareBindleMappers } from "../src/cloudflare.js";
import { cloudflareStaticScheduleMapper } from "../src/cloudflare-static-schedule.js";
import { expectCompleteCloudflarePricing } from "./fixtures/cloudflare-financial-spec.js";
import { application } from "./fixtures/cloudflare-scheduled-app.js";
import { includedBindingCoverage } from "./included-binding-coverage.js";
import { testStateOwnership } from "./route-fixture.js";

it("includes both scheduled and target Workers in financial admission", async () => {
	const directory = mkdtempSync(join(tmpdir(), "hobo-schedule-plan-"));
	const prior = process.env.ALCHEMY_HOME;
	process.env.ALCHEMY_HOME = join(directory, "auth");
	try {
		const webMain = fileURLToPath(
			new URL("./fixtures/cloudflare-scheduled-app.ts", import.meta.url),
		);
		const tickMain = fileURLToPath(
			new URL("./fixtures/cloudflare-scheduled-worker.mjs", import.meta.url),
		);
		const fence = {
			sourceDigest: `sha256:${"a".repeat(64)}`,
			environmentDigest: `sha256:${"b".repeat(64)}`,
			proofRef: "host:schedule",
			verify: () => true,
		};
		const sourceRequirements = [
			{
				resourceId: "web",
				resourceType: Worker.Type,
				bindleName: "shop",
				applicationName: "web",
				sourceKind: "worker",
				sourcePath: webMain,
			},
			{
				resourceId: "tick",
				resourceType: Worker.Type,
				bindleName: "shop",
				applicationName: "tick",
				sourceKind: "cloudflare-scheduled-worker",
				sourcePath: tickMain,
			},
		];
		const program = mapBindleToAlchemy(
			application,
			{
				...cloudflareBindleMappers({
					workerModules: { web: webMain },
					sourceFence: fence,
				}),
				schedule: cloudflareStaticScheduleMapper({
					workerModules: { tick: tickMain },
					sourceFence: fence,
					verifyTarget: () => true,
				}),
			},
			{ assessRequirements: () => ({ status: "supported" as const }) },
		);
		const stub = Provider.succeed(Worker as never, {
			precreate: () => Effect.die(Error("unexpected provider effect")),
			reconcile: () => Effect.die(Error("unexpected provider effect")),
			delete: () => Effect.void,
		});
		const providers = Layer.effect(
			Providers,
			Provider.collection([Worker]),
		).pipe(Layer.provide(stub));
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
			runtimeDirectory: join(directory, "runtime"),
			target: alchemyTarget({
				targetId: "yard",
				tenantId: "tenant-a",
				stackName: "Demo",
				stage: "test",
				programResourceId: "app",
				sourceDigest: fence.sourceDigest,
				inventoryEvidenceRef: "inventory:1",
				resources: ["web", "tick"].map((resourceId) => ({
					resourceId,
					resourceType: Worker.Type,
					providerId: "cloudflare",
					providerAccountRef: "account-a",
					productId: "synthetic",
				})),
			}),
			composite: {
				proofRef: fence.proofRef,
				environmentDigest: fence.environmentDigest,
				sourceRequirements,
				verifyEnvironment: () => true,
				bindingFinancialCoverage: includedBindingCoverage([
					["tick", ["HOBO_SCHEDULE_TARGET"]],
				]),
				verifyPlan: ({ scope, sourceClaims, bindingCoverage }) =>
					scope.length === 2 &&
					sourceClaims.length === 2 &&
					bindingCoverage.length === 1 &&
					bindingCoverage[0]?.ownerId === "tick" &&
					bindingCoverage[0]?.bindingId === "HOBO_SCHEDULE_TARGET" &&
					bindingCoverage[0]?.coverage === "included",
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
		expect(preview.changes).toBe(2);
		const plan = observed[0];
		if (!plan) throw Error("financial preview missing");
		expect(
			plan.resources.map((resource) => resource.resourceId).sort(),
		).toEqual(["tick", "web"]);
		expectCompleteCloudflarePricing(plan, ["tick", "web"]);
	} finally {
		if (prior === undefined) delete process.env.ALCHEMY_HOME;
		else process.env.ALCHEMY_HOME = prior;
		rmSync(directory, { recursive: true, force: true });
	}
}, 120_000);
