import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	checkRecoveryEvidence,
	createInProcessCredentialBroker,
	createInProcessExecutor,
	type DeploymentPlan,
	type IacProvider,
	parseRecoveryEvidence,
	recordRecoveryEvidence,
	recoveryEvidenceStream,
	runCompensation,
	runOrchestrator,
} from "@hobo/control-plane";
import { createInMemoryActorHost } from "@hobo/data-cqrs";
import { createRuntimeLocalEventStore } from "@hobo/runtime-local";
import { afterEach, describe, expect, it } from "vitest";

const deploymentId = "teardown-contract";
const tenant = "tenant-a";
const actor = { kind: "service", id: "station" } as const;
const plan: DeploymentPlan = {
	schema: "hobo.deployment-plan/v1",
	objective: "min-cost",
	dependencyOrder: ["orders", "web"],
	resources: [
		{ name: "orders", port: "database", provider: "local", deps: [] },
		{ name: "web", port: "compute", provider: "local", deps: ["orders"] },
	],
};
const backup = parseRecoveryEvidence({
	resourceId: "orders",
	statement: "backup:snapshots/orders-0142",
});
const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "hobo-teardown-contract-"));
	const store = createRuntimeLocalEventStore({ dataDir: dir });
	cleanups.push(() => {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const destroyed: string[] = [];
	const failures = new Map<string, Error>();
	const provider: IacProvider = {
		id: "local",
		preview: async () => ({ summary: "preview", changes: 1 }),
		apply: async () => ({}),
		destroy: async (program) => {
			destroyed.push(program.resourceId);
			const failure = failures.get(program.resourceId);
			failures.delete(program.resourceId);
			if (failure) throw failure;
		},
		refresh: async () => ({ drift: false, observed: {} }),
	};
	const deps = {
		store,
		actorHost: createInMemoryActorHost(),
		executor: createInProcessExecutor({ iac: provider }),
		broker: createInProcessCredentialBroker(),
		verifyResume: async () => true,
	};
	return {
		deps,
		destroyed,
		failures,
		up: () => runOrchestrator(deps, plan, deploymentId, { tenant, actor }),
		down: (evidence = [] as (typeof backup)[], target = plan) =>
			runCompensation(
				deps,
				target,
				deploymentId,
				{ resourceId: "*", reason: "operator-requested teardown" },
				{ tenant, actor, recoveryEvidence: evidence },
			),
		history: async () => {
			const events = [];
			for await (const event of store.read(`deployment:${deploymentId}`))
				events.push(event);
			return events;
		},
	};
}

describe("teardown contract", () => {
	it("hands off without a write or provider call when evidence is missing", async () => {
		const f = fixture();
		await f.up();
		const before = await f.history();
		const refused = await f.down();
		expect(refused).toMatchObject({
			status: "needs-human",
			destroyedOrder: [],
			missingRecoveryEvidence: ["orders"],
		});
		expect(await f.history()).toEqual(before);
		expect(f.destroyed).toEqual([]);
	});

	it("records evidence with the transition start and drains dependents first", async () => {
		const f = fixture();
		await f.up();
		const result = await f.down([backup]);
		expect(result).toMatchObject({
			status: "rolled-back",
			destroyedOrder: ["web", "orders"],
		});
		const evidence = result.events.findIndex(
			(event) => event.type === "deployment.RecoveryEvidenceRecorded",
		);
		expect(result.events[evidence]).toMatchObject({
			actor,
			data: { evidence: backup },
		});
		expect(result.events[evidence + 1]?.type).toBe(
			"deployment.TransitionStarted",
		);
	});

	it("needs no evidence for resources known to be absent", async () => {
		const f = fixture();
		expect((await f.down()).status).toBe("rolled-back");
		await f.up();
		await f.down([backup]);
		f.destroyed.length = 0;
		expect((await f.down()).status).toBe("rolled-back");
		expect(f.destroyed).toEqual([]);
	});

	it("resumes an interrupted teardown from the recorded evidence", async () => {
		const f = fixture();
		await f.up();
		const run = f.deps.executor.run;
		f.deps.executor.run = async (program, credential, options) => {
			if (program.action === "destroy" && program.resourceId === "orders") {
				f.deps.executor.run = run;
				throw new Error("process stopped");
			}
			return run(program, credential, options);
		};
		await expect(f.down([backup])).rejects.toThrow("process stopped");
		expect(await f.down()).toMatchObject({
			status: "rolled-back",
			destroyedOrder: ["orders"],
		});
	});

	it("escalates an ambiguous destroy and does not repeat it", async () => {
		const f = fixture();
		await f.up();
		f.failures.set("orders", new Error("connection reset"));
		expect((await f.down([backup])).status).toBe("needs-human");
		expect((await f.down([backup])).status).toBe("needs-human");
		expect(f.destroyed).toEqual(["web", "orders"]);
		expect((await f.history()).map((event) => event.type)).not.toContain(
			"deployment.RolledBack",
		);
	});

	it("names a live resource the plan no longer declares and destroys nothing", async () => {
		const f = fixture();
		await f.up();
		const result = await f.down([backup], {
			...plan,
			dependencyOrder: ["orders"],
			resources: plan.resources.slice(0, 1),
		});
		expect(result).toMatchObject({
			status: "needs-human",
			pendingOperations: [
				{ resourceId: "web", reason: "resource-outside-plan" },
			],
		});
		expect(f.destroyed).toEqual([]);
	});

	it("requires new evidence after the resource is provisioned again", async () => {
		const f = fixture();
		await f.up();
		await f.down([backup]);
		await f.up();
		expect((await f.down()).missingRecoveryEvidence).toEqual(["orders"]);
	});

	it("does not admit a delegated teardown on an earlier statement", async () => {
		const { deps, history } = fixture();
		const record = (evidence: readonly (typeof backup)[]) =>
			recordRecoveryEvidence(
				deps.store,
				deploymentId,
				[{ resourceId: "orders", subject: "set-1" }],
				evidence,
				{ tenant, actor },
			);
		expect(await record([backup])).toEqual([]);
		expect(await record([])).toEqual(["orders"]);
		const recorded = [];
		for await (const event of deps.store.read(
			recoveryEvidenceStream(deploymentId),
		))
			recorded.push(event);
		expect(recorded).toMatchObject([
			{ actor, data: { subject: "set-1", evidence: backup } },
		]);
		expect(await history()).toEqual([]);
	});

	it.each([
		"backup:",
		"backup:https://bucket.example/orders?X-Amz-Signature=abc",
		"rollback:postgres://user:secret@db.example/orders",
		"waiver: ",
		"trust me",
	])("refuses the statement %j", (statement) => {
		expect(checkRecoveryEvidence({ resourceId: "orders", statement }).ok).toBe(
			false,
		);
	});
});
