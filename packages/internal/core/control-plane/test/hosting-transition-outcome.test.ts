import { readFileSync } from "node:fs";
import { fromJson } from "@bufbuild/protobuf";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createHostingTransitionCoordinator,
	createHostingTransitionPlan,
	type HostingOperationRequest,
	HostingTransitionAction,
	HostingTransitionPhase,
	HostingTransitionPlanSchema,
	type HostingTransitionProvider,
	hostingAdapterContractDigest,
	hostingTransitionContracts,
	type SharedHostingBudgetAuthority,
} from "../src/index.js";
import { memoryStore } from "./support/memory-store.js";

type Reserve = Parameters<SharedHostingBudgetAuthority["reserve"]>[0];
type Settle = Parameters<SharedHostingBudgetAuthority["settle"]>[0];

function ledger() {
	const intents: Reserve["intent"][] = [];
	const outcomes: Settle["outcome"][] = [];
	const charges: number[] = [];
	let row: Awaited<ReturnType<SharedHostingBudgetAuthority["lookup"]>> = {
		status: "missing",
		reservedMicros: 0,
	};
	const budget: SharedHostingBudgetAuthority = {
		persistence: "durable-cas",
		async reserve({ reservationId, planHash, commitment, intent }) {
			intents.push(intent);
			row = {
				status: "held",
				reservedMicros: commitment.reservedMicros,
				commitmentHash: commitment.commitmentHash,
				financialPlanHash: planHash,
			};
			return { ok: true, reservationId };
		},
		lookup: async () => row,
		async claimExecution({ executionDigest }) {
			row = { ...row, executionDigest };
			return { ok: true };
		},
		async uncertain() {
			row = { ...row, status: "uncertain" };
		},
		async settle({ settledMicros, outcome }) {
			outcomes.push(outcome);
			charges.push(settledMicros);
			row = { ...row, status: "settled", settledMicros };
			return { ok: true };
		},
	};
	return { budget, intents, outcomes, charges, hold: () => row.status };
}

function hosting(nowMs: number, failing?: HostingTransitionAction) {
	const provider: HostingTransitionProvider = {
		contractId: "test-hosting/v1",
		executionGuarantee: "idempotent-operation",
		effects: hostingTransitionContracts.mutate.effects,
		resilience: hostingTransitionContracts.mutate.resilience,
		execute: async () => undefined,
		observe: async ({ plan, operation }: HostingOperationRequest) => ({
			tenantId: plan.tenantId,
			transitionId: plan.transitionId,
			operationId: operation.operationId,
			operationDigest: operation.operationDigest,
			observedAtMs: nowMs,
			outcome: operation.action === failing ? "failed" : "applied",
			healthyBackends: 2,
			jurisdiction: "US",
			latencyMs: 20,
			capabilityDigest: "capabilities:v1",
			ready: true,
			evidenceRef: `observation:${operation.operationId}`,
			sourceRetired: operation.action === HostingTransitionAction.RETIRE,
			targetRetired: operation.action === HostingTransitionAction.RESTORE,
			usageFinal: operation.action === HostingTransitionAction.SETTLE,
			settledMicros: 0,
			sourcePlanId: plan.sourcePlanId,
			targetPlanId: plan.targetPlanId,
		}),
	};
	return provider;
}

function blueprintFor(fixture: string) {
	return fromJson(
		HostingTransitionPlanSchema,
		JSON.parse(
			readFileSync(
				new URL(
					`../contracts/hosting-transition-fixtures/${fixture}.json`,
					import.meta.url,
				),
				"utf8",
			),
		),
	);
}

it.each([
	{ fixture: "valid-plan", intent: "deploy", outcome: "deployed" },
	{
		fixture: "valid-plan",
		failing: HostingTransitionAction.VERIFY,
		intent: "deploy",
		outcome: "restored",
	},
	{
		fixture: "valid-decommission",
		intent: "decommission",
		outcome: "decommissioned",
	},
])(
	"tells the budget authority that $fixture was $outcome",
	async ({ fixture, failing, intent, outcome }) => {
		const blueprint = blueprintFor(fixture);
		const nowMs = blueprint.commitment?.evidence?.nowMs ?? 0;
		const provider = hosting(nowMs, failing);
		const { budget, intents, outcomes } = ledger();
		const plan = createHostingTransitionPlan({
			...blueprint,
			planDigest: "",
			existingReservationId: "",
			adapterContractDigest: hostingAdapterContractDigest(provider),
			maximumMutationResumes: 0,
		});
		const coordinator = createHostingTransitionCoordinator({
			store: memoryStore().store,
			budget,
			provider,
			context: {
				tenantId: plan.tenantId,
				actor: { kind: "service", id: "controller" },
				fenceToken: 1n,
			},
			nowMs: () => nowMs,
			authorize: async () => ({ allowed: true }),
		});
		let state = await coordinator.propose(plan);
		for (
			let step = 0;
			step < 20 && state.phase !== HostingTransitionPhase.SETTLED;
			step++
		) {
			await coordinator.dispatch(plan.transitionId);
			state = await coordinator.observe(plan.transitionId);
		}
		expect(state.phase, state.blockedReason).toBe(
			HostingTransitionPhase.SETTLED,
		);
		expect(intents).toEqual([intent]);
		expect(outcomes).toEqual([outcome]);
	},
);

describe("decommission settlement", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	async function decommission(
		execute: HostingTransitionProvider["execute"] = async () => undefined,
	) {
		const blueprint = blueprintFor("valid-decommission");
		const clock = { nowMs: blueprint.commitment?.evidence?.nowMs ?? 0 };
		const invoice = { final: false };
		const mutations: string[] = [];
		const reads: string[] = [];
		const recheckTimers: number[] = [];
		const { store, log } = memoryStore();
		const funds = ledger();
		const provider: HostingTransitionProvider = {
			...hosting(clock.nowMs),
			async execute(request) {
				mutations.push(request.operation.operationId);
				await execute(request);
			},
			async observe(request) {
				reads.push(request.operation.operationId);
				return {
					...(await hosting(clock.nowMs).observe(request)),
					usageFinal: invoice.final,
					settledMicros: invoice.final ? 4 : 0,
				};
			},
		};
		const plan = createHostingTransitionPlan({
			...blueprint,
			planDigest: "",
			adapterContractDigest: hostingAdapterContractDigest(provider),
			maximumMutationResumes: 0,
		});
		const restart = () =>
			createHostingTransitionCoordinator({
				store: {
					...store,
					async commit(request) {
						if (request.events[0]?.type === "hosting.TransitionUncertain")
							recheckTimers.push(request.effects?.length ?? 0);
						return store.commit(request);
					},
				},
				budget: funds.budget,
				provider,
				context: {
					tenantId: plan.tenantId,
					actor: { kind: "service", id: "controller" },
					fenceToken: 1n,
				},
				nowMs: () => clock.nowMs,
				authorize: async () => ({ allowed: true }),
			});
		const coordinator = restart();
		await coordinator.propose(plan);
		await coordinator.reserve(plan.transitionId);
		return {
			...funds,
			clock,
			coordinator,
			invoice,
			log,
			mutations,
			plan,
			reads,
			recheckTimers,
			restart,
		};
	}

	it.each([
		{ unfinishedReads: 1, timers: [1] },
		{ unfinishedReads: 5, timers: [1, 1, 0, 0, 0] },
	])(
		"keeps a confirmed deletion pending through $unfinishedReads unfinished usage reads and charges the final bill once",
		async ({ unfinishedReads, timers }) => {
			const f = await decommission();
			const id = f.plan.transitionId;
			await f.coordinator.dispatch(id);
			await f.coordinator.observe(id);
			for (let read = 0; read < unfinishedReads; read++) {
				const waiting = await f.coordinator.observe(id);
				expect(waiting).toMatchObject({
					phase: HostingTransitionPhase.RECONCILING,
					sourceRetirementConfirmed: true,
				});
				const readsBeforeBackoff = f.reads.length;
				await f.coordinator.observe(id);
				expect(f.reads).toHaveLength(readsBeforeBackoff);
				f.clock.nowMs += f.plan.observationBackoffMs;
			}
			expect(f.recheckTimers).toEqual(timers);
			expect(f.hold()).toBe("held");
			expect(f.charges).toEqual([]);

			f.invoice.final = true;
			const rerun = f.restart();
			expect(await rerun.dispatch(id)).toMatchObject({
				phase: HostingTransitionPhase.SETTLED,
				settledMicros: 4,
			});
			await rerun.dispatch(id);
			await rerun.observe(id);
			await rerun.cancel(id);
			expect(f.charges).toEqual([4]);
			expect(f.hold()).toBe("settled");
			expect(f.mutations).toHaveLength(1);
		},
	);

	it("never records an intact source when cancelled after retirement and still settles the deletion", async () => {
		const f = await decommission();
		const id = f.plan.transitionId;
		await f.coordinator.dispatch(id);
		await f.coordinator.observe(id);
		const cancelled = await f.coordinator.cancel(id);
		expect(JSON.stringify(f.log)).not.toContain("source is intact");
		expect(cancelled).toMatchObject({
			phase: HostingTransitionPhase.RECONCILING,
			cancelRequested: true,
			sourceRetirementConfirmed: true,
		});
		expect(f.hold()).toBe("uncertain");

		f.invoice.final = true;
		expect((await f.coordinator.observe(id)).phase).toBe(
			HostingTransitionPhase.SETTLED,
		);
		expect(f.outcomes).toEqual(["decommissioned"]);
		expect(f.charges).toEqual([4]);
		expect(f.mutations).toHaveLength(1);
	});

	it("holds uncertain funds after a retirement timeout and never deletes twice", async () => {
		vi.useFakeTimers();
		const f = await decommission(() => new Promise<void>(() => undefined));
		const id = f.plan.transitionId;
		const deleting = f.coordinator.dispatch(id);
		await vi.advanceTimersByTimeAsync(f.plan.operationTimeoutMs);
		expect(await deleting).toMatchObject({
			phase: HostingTransitionPhase.RECONCILING,
			sourceRetirementConfirmed: false,
		});
		expect(f.hold()).toBe("uncertain");

		await f.restart().dispatch(id);
		f.clock.nowMs += f.plan.observationBackoffMs;
		expect((await f.restart().dispatch(id)).operation?.action).toBe(
			HostingTransitionAction.SETTLE,
		);
		expect(f.mutations).toHaveLength(1);
		expect(f.charges).toEqual([]);
	});
});
