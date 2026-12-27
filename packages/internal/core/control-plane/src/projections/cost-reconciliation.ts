import {
	allowed,
	type Decision,
	type ReconciliationEntry,
	reconcileEntries,
} from "@hobo/core/decision";
import { compareCodeUnits } from "@hobo/core/order";
import {
	type PlacementReview,
	reviewPlacementCosts,
} from "./placement-review.js";

export interface EstimatedCost {
	readonly resource: string;
	readonly minorUnits: number;
}

export interface ActualCost {
	readonly resource: string;
	readonly minorUnits: number;
	readonly currency?: string;
}

export interface CostReconciliationInput {
	readonly deploymentId: string;
	readonly currency: string;
	readonly estimatePeriodMs: number;
	readonly observedWindowMs: number;
	readonly estimated: readonly EstimatedCost[];
	readonly actual: readonly ActualCost[];
	readonly toleranceBasisPoints?: number;
}

export type CostFindingKind = "variance" | "unestimated" | "unrealized";

export interface CostFinding {
	readonly kind: CostFindingKind;
	readonly resource: string;
	readonly estimatedMinorUnits: number;
	readonly actualMinorUnits: number;
	readonly varianceMinorUnits: number;
	readonly detail: string;
}

export type CostReconciliationStatus =
	| "reconciled"
	| "over"
	| "under"
	| "mixed"
	| "unverifiable"
	| "insufficient-window"
	| "currency-mismatch";

export interface CostTotals {
	readonly estimatedMinorUnits: number;
	readonly actualMinorUnits: number;
	readonly varianceMinorUnits?: number;
	readonly unestimatedMinorUnits: number;
	readonly unrealizedMinorUnits: number;
}

export interface CostReconciliationReport {
	readonly deploymentId: string;
	readonly currency: string;
	readonly status: CostReconciliationStatus;
	readonly coverage: number;
	readonly totals: CostTotals;
	readonly findings: readonly CostFinding[];
}

function sumBy(
	entries: readonly { resource: string; minorUnits: number }[],
): Map<string, number> {
	const totals = new Map<string, number>();
	for (const entry of entries)
		totals.set(
			entry.resource,
			(totals.get(entry.resource) ?? 0) + entry.minorUnits,
		);
	return totals;
}

function varianceStatus(
	decision: Decision,
	findings: readonly CostFinding[],
): CostReconciliationStatus {
	if (decision.verdict === "allow") return "reconciled";
	if (decision.verdict === "unknown") return "unverifiable";
	const diverging = findings.filter((finding) => finding.kind !== "unrealized");
	const over = diverging.filter((finding) => finding.varianceMinorUnits > 0);
	const under = diverging.filter((finding) => finding.varianceMinorUnits < 0);
	if (over.length > 0 && under.length > 0) return "mixed";
	return over.length > 0 ? "over" : "under";
}

function total(values: Iterable<number>): number {
	let sum = 0;
	for (const value of values) sum += value;
	return sum;
}

export function reconcileCost(
	input: PlacementReview,
): ReturnType<typeof reviewPlacementCosts>;
export function reconcileCost(
	input: CostReconciliationInput,
): CostReconciliationReport;
export function reconcileCost(
	input: CostReconciliationInput | PlacementReview,
): CostReconciliationReport | ReturnType<typeof reviewPlacementCosts> {
	if ("period" in input) return reviewPlacementCosts(input, reconcileCost);
	const estimatedBy = sumBy(input.estimated);
	const actualBy = sumBy(input.actual);
	const estimatedMinorUnits = total(estimatedBy.values());
	const actualMinorUnits = total(actualBy.values());

	const coverage =
		input.estimatePeriodMs <= 0
			? 1
			: Math.min(1, input.observedWindowMs / input.estimatePeriodMs);

	const mixedCurrency = input.actual.some(
		(entry) =>
			entry.currency !== undefined && entry.currency !== input.currency,
	);

	if (mixedCurrency || coverage < 1) {
		return {
			deploymentId: input.deploymentId,
			currency: input.currency,
			status: mixedCurrency ? "currency-mismatch" : "insufficient-window",
			coverage,
			totals: {
				estimatedMinorUnits,
				actualMinorUnits,
				unestimatedMinorUnits: 0,
				unrealizedMinorUnits: 0,
			},
			findings: [],
		};
	}

	const tolerance = input.toleranceBasisPoints ?? 0;
	const findings: CostFinding[] = [];
	let unestimatedMinorUnits = 0;
	let unrealizedMinorUnits = 0;
	const lines: ReconciliationEntry[] = [];

	for (const [resource, estimated] of estimatedBy) {
		const observed = actualBy.get(resource);
		if (observed === undefined) {
			unrealizedMinorUnits += estimated;
			findings.push({
				kind: "unrealized",
				resource,
				estimatedMinorUnits: estimated,
				actualMinorUnits: 0,
				varianceMinorUnits: 0,
				detail: `${resource} was estimated at ${estimated} but never charged for`,
			});
			continue;
		}
		const variance = observed - estimated;
		const allowed = (Math.abs(estimated) * tolerance) / 10_000;
		lines.push({
			key: resource,
			expected: estimated,
			observed,
			tolerance: allowed,
		});
		if (Math.abs(variance) <= allowed) continue;
		findings.push({
			kind: "variance",
			resource,
			estimatedMinorUnits: estimated,
			actualMinorUnits: observed,
			varianceMinorUnits: variance,
			detail: `${resource} was estimated at ${estimated} and cost ${observed}`,
		});
	}

	for (const [resource, observed] of actualBy) {
		if (estimatedBy.has(resource)) continue;
		unestimatedMinorUnits += observed;
		lines.push({ key: resource, expected: 0, observed, tolerance: 0 });
		findings.push({
			kind: "unestimated",
			resource,
			estimatedMinorUnits: 0,
			actualMinorUnits: observed,
			varianceMinorUnits: observed,
			detail: `${resource} cost ${observed} and was never estimated`,
		});
	}

	findings.sort((a, b) => compareCodeUnits(a.resource, b.resource));

	const varianceMinorUnits =
		actualMinorUnits - (estimatedMinorUnits - unrealizedMinorUnits);

	return {
		deploymentId: input.deploymentId,
		currency: input.currency,
		status: varianceStatus(
			reconcileEntries(lines, allowed("no charged lines to compare")),
			findings,
		),
		coverage,
		totals: {
			estimatedMinorUnits,
			actualMinorUnits,
			varianceMinorUnits,
			unestimatedMinorUnits,
			unrealizedMinorUnits,
		},
		findings,
	};
}
