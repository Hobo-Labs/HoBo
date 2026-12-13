import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Table } from "@alchemy.run/aws/DynamoDB";
import { Providers } from "@alchemy.run/aws/Providers";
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
	awsDynamoDurableTopicBusesMappers,
	withAwsDynamoDurableTopicBuses,
} from "../src/aws-topic-bus-mapper.js";
import {
	awsDynamoDurableTopicMappers,
	withAwsDynamoDurableTopic,
} from "../src/aws-topic-mapper.js";
import { testStateOwnership } from "./route-fixture.js";

function stub<R extends ResourceLike>(resource: ResourceClass<R>) {
	return Provider.succeed(resource, {
		precreate: () => Effect.die(new Error("unexpected provider effect")),
		reconcile: () => Effect.die(new Error("unexpected provider effect")),
		delete: () => Effect.void,
	});
}

it.each([false, true])(
	"requires pricing coverage for both mapped topic journals (shared buses: %s)",
	async (sharedBuses) => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-topic-plan-"));
		const prior = process.env.ALCHEMY_HOME;
		process.env.ALCHEMY_HOME = join(dir, "auth");
		try {
			const groups = [
				["events", "events-dead"],
				["audit", "audit-dead"],
			] as const;
			const app = sharedBuses
				? withAwsDynamoDurableTopicBuses(
						bindle("shop", (b) => ({
							events: b.topic(),
							"events-dead": b.topic(),
							audit: b.topic(),
							"audit-dead": b.topic(),
						})),
						groups,
					)
				: withAwsDynamoDurableTopic(
						bindle("shop", (b) => ({ events: b.topic(), audit: b.topic() })),
						{ events: true, audit: true },
					);
			const mappers = sharedBuses
				? awsDynamoDurableTopicBusesMappers(groups)
				: awsDynamoDurableTopicMappers();
			const program = mapBindleToAlchemy(app, mappers, {
				assessRequirements: () => ({ status: "supported" }),
			});
			const providers = Layer.effect(
				Providers,
				Provider.collection([Table]),
			).pipe(Layer.provide(stub(Table)));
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
							resourceId: "events",
							resourceType: Table.Type,
							providerId: "sandbox",
							providerAccountRef: "account-a",
							productId: "sandbox",
						},
						{
							resourceId: "audit",
							resourceType: Table.Type,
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
			const diff = await provider.preview({
				programId: "p",
				deploymentId: "d",
				resourceId: "app",
				provider: "aws",
				driver: "external",
				action: "apply",
				stackName: "Demo",
			});
			expect(diff.changes).toBe(2);
			const plan = observed[0];
			if (!plan) throw new Error("financial preview missing");
			expect(
				plan.resources.map((resource) => resource.resourceId).sort(),
			).toEqual(["audit", "events"]);
			const scenario = makeScenario({
				charges: [perUnitCharge("runtime", "minute", "0.25")],
				candidate: [
					workload("agreement-a", [usage("minute", "4", "minute")]),
					workload("agreement-a", [usage("minute", "4", "minute")]),
				],
			});
			const authority = {} as IacFinancialServicesOptions["authority"];
			const base = {
				authority,
				now: () => "2026-01-02T00:00:00Z",
				verifyLiability: () => false,
				authorize: () => {
					throw new Error("unexpected authorization");
				},
				issueLiability: () => {
					throw new Error("unexpected liability request");
				},
			};
			const unpriced = createIacFinancialServices(base).assess(plan);
			expect(unpriced).toMatchObject({
				quote: { ok: false, code: "PRICING_MODEL_UNAVAILABLE" },
				budget: { evaluation: "not-evaluated" },
			});
			const permittedUnpriced = createIacFinancialServices({
				...base,
				unpriced: {
					authorize: () => {
						throw new Error("unexpected unpriced authorization");
					},
				},
			}).assess(plan);
			expect(permittedUnpriced).toMatchObject({
				admissionPath: {
					kind: "unpriced-policy",
					budget: "bypassed-if-authorized",
				},
				budget: { evaluation: "not-evaluated", reservation: "not-created" },
			});
			const partial = createIacFinancialServices({
				...base,
				unpriced: {
					authorize: () => {
						throw new Error("unexpected unpriced authorization");
					},
				},
				pricing: {
					modelId: "terms",
					revision: "1",
					scenario,
					bindings: [{ resourceId: "events", candidateIndex: 0 }],
				},
			}).assess(plan);
			expect(partial.quote).toMatchObject({
				ok: false,
				code: "TARGET_PRICING_INCOMPLETE",
			});
			expect(partial.admissionPath).toEqual({
				kind: "unavailable",
				code: "TARGET_PRICING_INCOMPLETE",
			});
			const complete = createIacFinancialServices({
				...base,
				pricing: {
					modelId: "terms",
					revision: "1",
					scenario,
					bindings: [
						{ resourceId: "events", candidateIndex: 0 },
						{ resourceId: "audit", candidateIndex: 1 },
					],
				},
			}).assess(plan);
			if (!complete.quote.ok) throw new Error(JSON.stringify(complete.quote));
			expect(complete).toMatchObject({
				quote: { ok: true },
				admissionPath: {
					kind: "bounded-budget",
					budget: "evaluation-required",
				},
				budget: { evaluation: "not-evaluated" },
			});
		} finally {
			if (prior === undefined) delete process.env.ALCHEMY_HOME;
			else process.env.ALCHEMY_HOME = prior;
			rmSync(dir, { recursive: true, force: true });
		}
	},
	30_000,
);
