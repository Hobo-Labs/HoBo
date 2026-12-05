import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeploymentStrategy } from "@alchemy.run/aws/AppConfig";
import { Providers } from "@alchemy.run/aws/Providers";
import { inMemoryState, Stack } from "alchemy";
import * as Alchemist from "alchemy/Alchemist";
import * as Provider from "alchemy/Provider";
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
	usage,
	workload,
} from "../../../../economics/pricing/test/fixtures.js";
import {
	awsRolloutStrategyMappers,
	withAwsRolloutStrategies,
} from "../src/aws-rollout-strategy.js";
import { mapBindleToAlchemy } from "../src/bindle.js";
import {
	alchemyTarget,
	createAlchemyIacProvider,
	type FinancialPlan,
} from "../src/index.js";
import { testStateOwnership } from "./route-fixture.js";

it("includes the mapped strategy in every pricing admission path", async () => {
	const dir = mkdtempSync(join(tmpdir(), "hobo-rollout-plan-"));
	const prior = process.env.ALCHEMY_HOME;
	process.env.ALCHEMY_HOME = join(dir, "auth");
	try {
		const app = bindle("shop", (b) => ({ release: b.rollout() }));
		const program = mapBindleToAlchemy(
			withAwsRolloutStrategies(app, { release: true }),
			awsRolloutStrategyMappers({
				durationMinutes: 20,
				growthPercent: 25,
				bakeMinutes: 5,
			}),
			{ assessRequirements: () => ({ status: "supported" as const }) },
		);
		const stub = Provider.succeed(DeploymentStrategy, {
			precreate: () => Effect.die(new Error("unexpected provider effect")),
			reconcile: () => Effect.die(new Error("unexpected provider effect")),
			delete: () => Effect.void,
		});
		const providers = Layer.effect(
			Providers,
			Provider.collection([DeploymentStrategy]),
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
						resourceId: "release",
						resourceType: DeploymentStrategy.Type,
						providerId: "sandbox",
						providerAccountRef: "account-a",
						productId: "sandbox",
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
			provider: "aws",
			driver: "external",
			action: "apply",
			stackName: "Demo",
		});
		expect(preview.changes).toBe(1);
		const plan = observed[0];
		if (!plan) throw new Error("financial preview missing");
		expect(plan.resources.map((resource) => resource.resourceId)).toEqual([
			"release",
		]);
		const base = {
			authority: {} as IacFinancialServicesOptions["authority"],
			now: () => "2026-01-02T00:00:00Z",
			verifyLiability: () => false,
			authorize: () => {
				throw new Error("unexpected authorization");
			},
			issueLiability: () => {
				throw new Error("unexpected liability");
			},
		};
		expect(createIacFinancialServices(base).assess(plan)).toMatchObject({
			quote: { ok: false, code: "PRICING_MODEL_UNAVAILABLE" },
			admissionPath: { kind: "unavailable" },
			budget: { evaluation: "not-evaluated", reservation: "not-created" },
		});
		const unpriced = {
			authorize: () => {
				throw new Error("unexpected unpriced authorization");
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
			candidate: [workload("agreement-a", [usage("minute", "4", "minute")])],
		});
		const pricing = {
			modelId: "terms",
			revision: "1",
			scenario,
			bindings: [{ resourceId: "release", candidateIndex: 0 }],
		};
		expect(
			createIacFinancialServices({
				...base,
				unpriced,
				pricing: { ...pricing, bindings: [] },
			}).assess(plan),
		).toMatchObject({
			quote: { ok: false, code: "TARGET_PRICING_INCOMPLETE" },
			admissionPath: { kind: "unavailable", code: "TARGET_PRICING_INCOMPLETE" },
		});
		expect(
			createIacFinancialServices({ ...base, pricing }).assess(plan),
		).toMatchObject({
			quote: { ok: true },
			admissionPath: { kind: "bounded-budget", budget: "evaluation-required" },
			budget: { evaluation: "not-evaluated", reservation: "not-created" },
		});
	} finally {
		if (prior === undefined) delete process.env.ALCHEMY_HOME;
		else process.env.ALCHEMY_HOME = prior;
		rmSync(dir, { recursive: true, force: true });
	}
}, 30_000);
