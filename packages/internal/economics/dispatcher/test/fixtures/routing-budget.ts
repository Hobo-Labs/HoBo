import {
	foldBudgetSignals,
	scopedBudgetSignalUpdate,
} from "@hobo/economics-broker";
export function routingBudget(tenantId: string) {
	const identity = {
		tenantId,
		budgetId: "hosting",
		periodId: "manual-1",
		policyRevision: "r1",
	};

	const accounting = Array.from({ length: 10 }, (_, sample) =>
		sample % 2 === 0
			? {
					type: "meter.UsageRecorded",
					data: { ...identity, costUsd: sample === 0 ? 81 : 2 },
				}
			: { type: "budget.CreditApplied", data: { ...identity, amountUsd: 2 } },
	);
	const signals = foldBudgetSignals(accounting, {
		budgetUsd: 100,
		thresholds: [0.8],
		identity,
	}).signals;
	return {
		identity,
		admitSignal: scopedBudgetSignalUpdate,
		transition(cycle = 1) {
			const fact = signals.find((event) => event.data.cycle === cycle);
			if (!fact) throw new Error("missing routing budget transition");
			return { kind: "budget" as const, fact };
		},
	};
}
