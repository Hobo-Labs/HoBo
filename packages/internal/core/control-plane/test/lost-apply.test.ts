import { parseManifest } from "@hobo/bindles";
import { OptimisticSequenceConflictError, type PrincipalRef } from "@hobo/core";
import { isJsonObject } from "@hobo/core/json";
import { createInMemoryActorHost } from "@hobo/data-cqrs";
import { expect, it } from "vitest";
import {
	createInProcessCredentialBroker,
	createInProcessExecutor,
	type DeploymentPlan,
	deploy,
	type Executor,
	type OrchestratorDeps,
	parseRecoveryEvidence,
	resolveResourceReconciliation,
	runCompensation,
	runOrchestrator,
} from "../src/index.js";
import type { PlannerRegistry } from "../src/registry/catalog.js";
import { memoryStore } from "./support/memory-store.js";

type Attempt = "succeed" | "lose-record" | "fatal" | "retryable";

const actor: PrincipalRef = { kind: "user", id: "user:alice" };
const scope = { tenant: "acme", actor };
const deploymentId = "web";

const registry: PlannerRegistry = {
	catalogHash: "sha256:test",
	providers: () => ["self"],
	definitions: () => [
		{
			port: "kv",
			id: "kv",
			providerId: "self",
			features: [],
			regions: ["eu"],
			specificity: 1,
			priority: 1,
			cost: {
				sku: "local",
				marginalPrice: "0",
				unit: "hour",
				pricingStatus: "verified-zero",
			},
			satisfies: () => ({ kind: "full" }),
		},
	],
};

async function harness(
	attempts: Readonly<Record<string, readonly Attempt[]>>,
	host: Pick<OrchestratorDeps, "verifyResume"> = { verifyResume: () => true },
) {
	const { store, log } = memoryStore();
	const actorHost = createInMemoryActorHost();
	const live = new Set<string>();
	const applies: string[] = [];
	const script = new Map(
		Object.entries(attempts).map(([name, steps]) => [name, [...steps]]),
	);
	const plan = async (names: readonly string[]): Promise<DeploymentPlan> => {
		const planned = await deploy(
			{ store, actorHost, registry },
			{
				deploymentId,
				bindle: parseManifest({
					schema: "hobo.manifest/v1",
					componentHost: { kind: "wasmtime", version: "1.0.0" },
					resources: Object.fromEntries(
						names.map((name) => [name, { type: "data.v1", port: "kv" }]),
					),
				}),
			},
			scope,
		);
		if (planned.status !== "planned") throw new Error(planned.reason);
		return planned.plan;
	};
	const provider = createInProcessExecutor({
		iac: {
			id: "local",
			preview: async () => ({ summary: "one change", changes: 1 }),
			apply: async ({ resourceId }) => {
				live.add(resourceId);
				return {};
			},
			destroy: async ({ resourceId }) => {
				live.delete(resourceId);
			},
			refresh: async () => ({ drift: false, observed: {} }),
		},
	});
	const executor: Executor = {
		driver: "local",
		async run(program, credential) {
			if (program.action !== "apply") return provider.run(program, credential);
			applies.push(program.resourceId);
			const attempt = script.get(program.resourceId)?.shift() ?? "succeed";
			if (attempt === "fatal" || attempt === "retryable") {
				const refused = await createInProcessExecutor({
					iac: {
						id: "local",
						preview: async () => {
							throw new Error("quota");
						},
						apply: async () => ({}),
						destroy: async () => {},
						refresh: async () => ({ drift: false, observed: {} }),
					},
				}).run(program, credential);
				if (refused.status !== "failed" || refused.requiresReconciliation)
					throw new Error("the refusal must have no effect");
				return { ...refused, classification: attempt };
			}
			const result = await provider.run(program, credential);
			if (attempt === "lose-record") await plan(["other"]);
			return result;
		},
	};
	const target = await plan(Object.keys(attempts));
	const deps = {
		store,
		actorHost,
		executor,
		broker: createInProcessCredentialBroker(),
		...host,
	};
	const up = () => runOrchestrator(deps, target, deploymentId, scope);
	return {
		live,
		applies,
		up,
		loseFirstApply: async () => {
			await expect(up()).rejects.toBeInstanceOf(
				OptimisticSequenceConflictError,
			);
			expect([...live]).toEqual(["a"]);
		},
		down: () =>
			runCompensation(
				deps,
				target,
				deploymentId,
				{ resourceId: "a", reason: "operator-requested teardown" },
				{
					...scope,
					recoveryEvidence: [
						parseRecoveryEvidence({
							resourceId: "a",
							statement: "waiver:disposable",
						}),
					],
				},
			),
		reconcileAsApplied: async () => {
			const failure = log.findLast((event) => event.type === "resource.Failed");
			if (failure === undefined) throw new Error("no failure was recorded");
			return resolveResourceReconciliation(
				{
					store,
					actorHost,
					authorize: () => true,
					verifyOutcome: () => true,
					verifyFinancial: () => true,
				},
				{
					...scope,
					deploymentId,
					resourceId: "a",
					failureEventId: failure.id,
					evidenceRef: "provider:a",
					operation: "apply",
					outcome: { kind: "applied", outputs: {} },
					financial: { disposition: "none", evidenceRef: "billing:none" },
				},
			);
		},
		failures: () =>
			log.flatMap((event) =>
				event.type === "resource.Failed" && isJsonObject(event.data)
					? [event.data]
					: [],
			),
		types: () => log.map((event) => event.type),
	};
}

it.each(["fatal", "retryable"] as const)(
	"needs a human when a %s retry follows an apply that was never recorded",
	async (failure) => {
		const h = await harness({ a: ["lose-record", failure] });
		await h.loseFirstApply();

		expect((await h.up()).status).toBe("needs-human");
		expect(h.failures()).toEqual([
			expect.objectContaining({
				resourceId: "a",
				reason: expect.stringContaining("quota"),
				requiresReconciliation: true,
				reconciliationOperation: "apply",
			}),
		]);

		expect((await h.up()).status).toBe("needs-human");
		expect(h.applies).toEqual(["a", "a"]);
		expect([...h.live]).toEqual(["a"]);
		expect(h.types()).not.toContain("deployment.RolledBack");
	},
);

it.each(["fatal", "retryable"] as const)(
	"tears down a lost apply after a %s retry only once it is reconciled",
	async (failure) => {
		const h = await harness({ a: ["lose-record", failure] });
		await h.loseFirstApply();
		await h.up();

		expect((await h.down()).status).toBe("needs-human");
		expect([...h.live]).toEqual(["a"]);

		await h.reconcileAsApplied();
		expect(await h.down()).toMatchObject({
			status: "rolled-back",
			destroyedOrder: ["a"],
		});
		expect(h.live.size).toBe(0);
	},
);

it.each([
	{ verifier: "is absent", host: {} },
	{ verifier: "refuses", host: { verifyResume: () => false } },
	{
		verifier: "throws",
		host: {
			verifyResume: () => {
				throw new Error("verifier unavailable");
			},
		},
	},
])(
	"names the lost apply when the resume verifier $verifier",
	async ({ host }) => {
		const h = await harness({ a: ["lose-record", "fatal"] }, host);
		await h.loseFirstApply();

		expect(await h.up()).toMatchObject({
			status: "needs-human",
			pendingOperations: [
				{ resourceId: "a", operation: "apply", reason: "resume-unverified" },
			],
		});
		expect(await h.down()).toMatchObject({
			status: "needs-human",
			pendingOperations: [
				{ resourceId: "a", operation: "apply", reason: "apply-in-progress" },
			],
		});
		expect(h.applies).toEqual(["a"]);
		expect([...h.live]).toEqual(["a"]);
	},
);

it("completes when the retry of a lost apply succeeds", async () => {
	const h = await harness({ a: ["lose-record", "succeed"] });
	await h.loseFirstApply();

	expect((await h.up()).status).toBe("deployed");
	expect((await h.down()).status).toBe("rolled-back");
	expect(h.live.size).toBe(0);
});

it("rolls back a fatal failure on the first attempt", async () => {
	const h = await harness({ a: ["succeed"], b: ["fatal"] });

	expect(await h.up()).toMatchObject({
		status: "rolled-back",
		compensation: { destroyedOrder: ["a"] },
	});
	expect(h.live.size).toBe(0);
});

it("keeps retrying after a recorded failure and rolls back a later fatal one", async () => {
	const h = await harness({ a: ["retryable", "retryable", "fatal"] });

	expect((await h.up()).status).toBe("waiting");
	expect((await h.up()).status).toBe("waiting");
	expect((await h.up()).status).toBe("rolled-back");
	expect(h.applies).toEqual(["a", "a", "a"]);
});

it("deploys when a retry succeeds after a recorded failure", async () => {
	const h = await harness({ a: ["retryable", "succeed"] });

	expect((await h.up()).status).toBe("waiting");
	expect((await h.up()).status).toBe("deployed");
});
