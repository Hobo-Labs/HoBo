import type {
	BudgetReservation,
	HostingQuote,
	LocalHostingProof,
	YardPlacementReceipt,
} from "../src/index.js";

declare const receipt: YardPlacementReceipt;
if (receipt.fundingSource === "budget") {
	const quote: HostingQuote = receipt.hostingQuote;
	const reservation: BudgetReservation = receipt.budgetReservation;
	const evaluated: "evaluated" = receipt.budgetEvaluation;
	// @ts-expect-error A budget receipt cannot also claim a local proof.
	const local: LocalHostingProof = receipt.localHostingProof;
	void [quote, reservation, evaluated, local];
} else {
	const proof: LocalHostingProof = receipt.localHostingProof;
	const notEvaluated: "not-evaluated" = receipt.budgetEvaluation;
	const catalog: "catalog" = receipt.costRouting;
	// @ts-expect-error A local-proof receipt does not contain a budget reservation.
	const reservation: BudgetReservation = receipt.budgetReservation;
	void [proof, notEvaluated, catalog, reservation];
}
