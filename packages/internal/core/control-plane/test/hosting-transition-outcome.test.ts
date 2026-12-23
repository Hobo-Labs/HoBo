import { readFileSync } from "node:fs";
import { fromJson } from "@bufbuild/protobuf";
import { expect, it } from "vitest";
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
		uncertain: async () => undefined,
		async settle({ settledMicros, outcome }) {
			outcomes.push(outcome);
			row = { ...row, status: "settled", settledMicros };
			return { ok: true };
		},
	};
	return { budget, intents, outcomes };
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
		const blueprint = fromJson(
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
