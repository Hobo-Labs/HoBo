import { type BudgetPolicy, parseBudgetPolicy } from "@hobo/core";
import type { FleetCapacity } from "@hobo/fleet-core";
import type { Account, Lease } from "../_generated/ci_pb.js";
import { ciBudgetPolicy, ciRoutingObjective } from "../policy.js";
import { ACTIVE_STATES, shouldCountLocalUsage } from "../routing.js";
import type { RunnerProviderState } from "./balance.js";
import type { RunnerFinancialModel, RunnerOfferCatalog } from "./models.js";
import { type RunnerCommercialState, usdToMicrosCeil } from "./pricing.js";

export function modelledOfferTerms(model: RunnerFinancialModel) {
	const priceMicrosPerMinute = usdToMicrosCeil(model.usdPerMinute);
	if (priceMicrosPerMinute === undefined)
		throw new TypeError(`invalid modelled rate ${model.usdPerMinute}`);
	return {
		priceMicrosPerMinute,
		freeMinutes: Number(model.monthlyFreeMinutes ?? "0"),
		concurrency: model.concurrency,
		sourceUrl: model.evidence.source,
		observedAt: model.evidence.observedAt,
		validUntil: model.evidence.validUntil,
	};
}

function usdFromMicros(micros: number): string {
	if (!Number.isSafeInteger(micros) || micros < 0)
		throw new TypeError("offer rate must be whole nonnegative microdollars");
	const whole = Math.floor(micros / 1_000_000);
	const fraction = String(micros % 1_000_000).padStart(6, "0");
	return `${whole}.${fraction}`;
}

export type RunnerAccountFacts = Readonly<{
	catalog: RunnerOfferCatalog;
	poolLabel: string;
	extraPoolLabels?: readonly string[];
	unhealthyOfferIds?: ReadonlySet<string>;
	publicRepositoryOfferIds?: ReadonlySet<string>;
	hoboCapacity?: FleetCapacity;
}>;

type ProviderOccupancy = Pick<
	RunnerProviderState,
	"activeJobs" | "concurrency" | "healthy"
>;

function hoboFromFleet(
	capacity: FleetCapacity,
	ceiling: number,
): ProviderOccupancy {
	return {
		activeJobs: Math.max(0, capacity.totalSlots - capacity.freeSlots),
		concurrency: Math.min(ceiling, capacity.totalSlots),
		healthy: capacity.healthy > 0,
	};
}

export function runnerProvidersFromAccount(
	account: Account,
	leases: readonly Lease[],
	facts: RunnerAccountFacts,
): RunnerProviderState[] {
	return account.offers.flatMap((offer) => {
		const base = facts.catalog.modelForOffer(offer);
		if (!base) return [];
		const isolated = base.binding === "inject";
		const mine = leases.filter((lease) => lease.offerId === offer.id);
		const holding = mine.filter((lease) => ACTIVE_STATES.has(lease.state));
		const counted = (lease: Lease) =>
			lease.state === "completed" &&
			shouldCountLocalUsage(lease, offer.observedAt);
		const settled = mine.filter(counted);
		const payerLeases = leases.filter((lease) =>
			lease.providerAccountId
				? lease.provider === offer.provider &&
					lease.providerAccountId === offer.providerAccountId
				: lease.offerId === offer.id,
		);
		const freeUsed =
			holding.reduce((sum, lease) => sum + lease.reservedFreeMinutes, 0) +
			settled.reduce((sum, lease) => sum + lease.billedFreeMinutes, 0);
		const {
			monthlyFreeMinutes: _catalogAllowance,
			concurrency: _catalogCeiling,
			...structural
		} = base;
		const classes = facts.catalog.models.filter(
			(candidate) =>
				!isolated &&
				candidate.provider === base.provider &&
				candidate.binding === base.binding &&
				candidate.runsOn === base.runsOn,
		);
		const observed: RunnerFinancialModel = {
			...structural,
			eligibility: {
				...base.eligibility,
				publicRepositories: classes.some(
					(candidate) => candidate.eligibility.publicRepositories === "yes",
				)
					? "yes"
					: base.eligibility.publicRepositories,
				privateRepositories:
					base.eligibility.privateRepositories ||
					classes.some(
						(candidate) => candidate.eligibility.privateRepositories,
					),
			},
			id: offer.id,
			binding: isolated ? "inject" : base.binding,
			runsOn: isolated ? facts.poolLabel : offer.runsOn,
			usdPerMinute: usdFromMicros(offer.priceMicrosPerMinute),
			evidence: {
				...base.evidence,
				source: offer.sourceUrl || base.evidence.source,
				observedAt: offer.observedAt,
				validUntil: offer.validUntil,
			},
		};
		const hasAllowance = offer.freeMinutes > 0;
		const model: RunnerFinancialModel = hasAllowance
			? { ...observed, monthlyFreeMinutes: String(offer.freeMinutes) }
			: observed;
		const commercial: RunnerCommercialState = hasAllowance
			? {
					subscribed: true,
					allowanceRemainingMinutes: String(
						Math.max(0, offer.freeMinutes - freeUsed),
					),
				}
			: { subscribed: true };
		const breakerClosed = facts.unhealthyOfferIds?.has(offer.id) !== true;
		const occupancy: ProviderOccupancy =
			isolated && facts.hoboCapacity
				? hoboFromFleet(facts.hoboCapacity, offer.concurrency)
				: {
						concurrency: offer.concurrency,
						activeJobs: payerLeases.filter((lease) =>
							ACTIVE_STATES.has(lease.state),
						).length,
						healthy: true,
					};
		return [
			{
				model,
				enabled: offer.enabled,
				...occupancy,
				healthy: breakerClosed && occupancy.healthy,
				commercial,
				publicRepositoriesEnabled:
					facts.publicRepositoryOfferIds?.has(offer.id) === true,
				payer: offer.providerAccountId,
				payerExposureMicros:
					offer.spentMicros +
					payerLeases
						.filter((lease) => ACTIVE_STATES.has(lease.state))
						.reduce((sum, lease) => sum + lease.reservedPaidMicros, 0) +
					payerLeases
						.filter(counted)
						.reduce((sum, lease) => sum + lease.paidMicros, 0),
				payerBudgetMicros: offer.budgetMicros,
				servesLabels: isolated ? (facts.extraPoolLabels ?? []) : [],
			},
		];
	});
}

/**
 * The policy the balancer evaluates for an account. An authored shared budget
 * policy is used as written. An account without one still goes through the
 * same evaluator, under a policy that says exactly what its legacy ceiling
 * said: one budget, no other constraint.
 */
export function runnerBudgetPolicy(account: Account): BudgetPolicy {
	return (
		ciBudgetPolicy(account) ??
		parseBudgetPolicy({
			schemaVersion: "hobo.budget-policy/v1",
			tenantId: account.id,
			budgetId: "ci-account",
			periodId: "legacy",
			revision: "legacy",
			workloads: ["ci"],
			currency: "USD",
			limitMicros: account.budgetMicros,
			objective: ciRoutingObjective(account.routingStrategy),
			enforcement: "conservative",
			periodKind: "manual",
			constraints: [],
		})
	);
}

export function runnerAccountExposure(
	account: Account,
	leases: readonly Lease[],
) {
	const mine = leases.filter((lease) => lease.accountId === account.id);
	const holding = mine.filter((lease) => ACTIVE_STATES.has(lease.state));
	return {
		exposureMicros:
			account.spentMicros +
			holding.reduce((sum, lease) => sum + lease.reservedPaidMicros, 0) +
			mine
				.filter(
					(lease) =>
						lease.state === "completed" &&
						(!account.usageObservedAt ||
							shouldCountLocalUsage(lease, account.usageObservedAt)),
				)
				.reduce((sum, lease) => sum + lease.paidMicros, 0),
		activeWork: holding.length,
		ceilingMicros: account.budgetMicros,
	};
}
