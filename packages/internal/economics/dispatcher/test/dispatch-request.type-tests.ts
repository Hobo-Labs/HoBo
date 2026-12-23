import type { RoutingDispatch } from "@hobo/stations";
import {
	type CreditLedgerView,
	createReservationLedger,
	type DispatcherRegistry,
	decideCandidateDispatch,
	decideDispatch,
	decidePlacement,
	type ReservationLedger,
	type ReservationLedgerOptions,
} from "../src/dispatcher.js";

export const stationDispatch: RoutingDispatch = decideCandidateDispatch;

export function dispatchWithoutLedger(registry: DispatcherRegistry) {
	// @ts-expect-error
	return decideDispatch({ registry, category: "runner", dispatchId: "d-1" });
}

export function dispatchWithoutRegistry(ledgerView: CreditLedgerView) {
	// @ts-expect-error
	return decideDispatch({ ledgerView, category: "runner", dispatchId: "d-1" });
}

export function dispatchUnknownCategory(
	registry: DispatcherRegistry,
	ledgerView: CreditLedgerView,
) {
	return decideDispatch({
		registry,
		ledgerView,
		// @ts-expect-error
		category: "database",
		dispatchId: "d-1",
	});
}

export function untypedBudgetFact(registry: DispatcherRegistry) {
	return decideDispatch({
		registry,
		category: "runner",
		dispatchId: "d-1",
		ledgerView: {
			view: "CreditLedgerView",
			seq: 1,
			accounts: [
				// @ts-expect-error
				{ providerId: "p1", dimension: "runner.minutes", budgetCap: "10" },
			],
		},
	});
}

export function ledgerFromNothing(options: ReservationLedgerOptions) {
	// @ts-expect-error
	return createReservationLedger(undefined, options);
}

export function expireWithoutTime(ledger: ReservationLedger) {
	// @ts-expect-error
	return ledger.expire({});
}

export function placementWithoutResource(ledgerView: CreditLedgerView) {
	// @ts-expect-error
	return decidePlacement({ resourceType: "db", ledgerView });
}
