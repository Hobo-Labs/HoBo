import { create } from "@bufbuild/protobuf";
import { evaluateBudgetPolicy } from "@hobo/core";
import { validFinancialTime } from "@hobo/economics-broker";
import {
	createDispatcherRegistry,
	decideDispatch,
} from "@hobo/economics-dispatcher";
import type {
	Account,
	CiRoutingRefusal as CiRoutingRefusalWire,
	Lease,
	Offer,
	SandboxAllowance,
} from "./_generated/ci_pb.js";
import {
	type RunnerRouteSkip,
	RunnerRouteSkipSchema,
} from "./_generated/runner_route_pb.js";
import { offerMinuteQuote } from "./label-work.js";
import {
	ciBudgetIdentity,
	ciBudgetLeaseScope,
	ciBudgetPolicy,
	ciRoutingObjective,
} from "./policy.js";
import {
	ciPayerId,
	hasCiPayer,
	hasUniqueCiOfferPayers,
} from "./provider-account.js";
import type { CiProviderRegistry } from "./provider-contract.js";
import { ciRouteFromDecision } from "./route-decision.js";
import type { RunnerSkipReason } from "./runner-order/decide.js";
import {
	machineShortfall,
	type RunnerMachineClass,
	type RunnerMachineNeeds,
} from "./runner-routing/machine-fit.js";
import { offerAtCommercialTerms } from "./runner-routing/pricing.js";
import { sandboxReservationQuote } from "./sandbox-pricing.js";
import { ciUsageAtOrBefore, ciUsageCeilingMs } from "./usage-time.js";
import { ACTIVE_STATES, shouldCountLocalUsage } from "./usage-watermark.js";

export interface CiRoutingCandidateCost {
	paidMicros: number;
	freeMinutes: number;
	sandboxReservedAllowance?: SandboxAllowance | undefined;
}
export type CiRoutingRefusal = Pick<
	CiRoutingRefusalWire,
	"code" | "reason" | "offerId"
>;
export type CiOfferPassed = Readonly<{
	reason: RunnerSkipReason;
	detail: string;
}>;
export interface CiRoutingOptions {
	providers: CiProviderRegistry;
	/** A plan requiring a native bound is never execution authorization. */
	phase?: "plan" | "admit";
	attempt?: number;
	queueDurationMs?: number;
	onRefusal?: (refusal: CiRoutingRefusal) => void;
	switchedOff?: (offerId: string) => CiOfferPassed | undefined;
	machine?: RunnerMachineNeeds | undefined;
	machineOf?: (offer: Offer) => RunnerMachineClass | undefined;
	unhealthyOfferIds?: ReadonlySet<string>;
}

function usd(micros: number): string {
	return `$${(micros / 1_000_000).toFixed(6)}`;
}

export function compareCiRoutingCandidates(
	left: CiRoutingCandidateCost,
	right: CiRoutingCandidateCost,
	strategy = "min-cost",
): number {
	const objective = ciRoutingObjective(strategy);
	function consumesFree(candidate: CiRoutingCandidateCost): boolean {
		const allowance = candidate.sandboxReservedAllowance;
		return (
			candidate.freeMinutes > 0 ||
			(allowance !== undefined &&
				[
					allowance.cpuVcpuMs,
					allowance.memoryMbMs,
					allowance.egressBytes,
					allowance.creations,
					allowance.proxyBytes,
					allowance.proxySessions,
					allowance.proxyControlCalls,
				].some((value) => value > 0))
		);
	}
	const freeDifference =
		Number(consumesFree(right)) - Number(consumesFree(left));
	if (objective === "maximize-credits" && freeDifference !== 0)
		return freeDifference;
	if (left.paidMicros !== right.paidMicros)
		return left.paidMicros - right.paidMicros;
	return freeDifference;
}

export function route(
	account: Account,
	leases: readonly Lease[],
	now: string,
	options: CiRoutingOptions = { providers: new Map() },
) {
	const refuse = (code: string, reason: string, offerId = "") => {
		options.onRefusal?.({ code, reason, offerId });
	};
	if (!validFinancialTime(now)) {
		refuse(
			"budget.invalid-time",
			"CI routing requires an authoritative current time",
		);
		return undefined;
	}
	let common: ReturnType<typeof ciBudgetPolicy>;
	try {
		common = ciBudgetPolicy(account);
		ciBudgetIdentity(account, now);
		if (common && !common.workloads.includes("ci"))
			throw new Error("budget policy does not cover CI");
		ciRoutingObjective(account.routingStrategy);
		if (
			common &&
			account.routingStrategy &&
			ciRoutingObjective(account.routingStrategy) !== common.objective
		)
			throw new Error("CI routing objective disagrees with budget policy");
	} catch (error) {
		refuse(
			"budget.invalid-policy",
			error instanceof Error ? error.message : "invalid CI budget policy",
		);
		return undefined;
	}
	const strategy = ciRoutingObjective(
		common?.objective ?? account.routingStrategy,
	);
	if (
		account.usageObservedAt &&
		!ciUsageAtOrBefore(account.usageObservedAt, now)
	)
		return undefined;
	if (!hasUniqueCiOfferPayers(account.offers)) {
		refuse(
			"budget.invalid-payer-inventory",
			"CI offers require a unique provider and native account per payer",
		);
		return undefined;
	}
	const financialScope = ciBudgetLeaseScope(account.id, common);
	const active = leases.filter(
		(lease) => financialScope(lease) && ACTIVE_STATES.has(lease.state),
	);
	const settled = leases.filter(
		(lease) => financialScope(lease) && lease.state === "completed",
	);
	if ([...active, ...settled].some((lease) => !hasCiPayer(lease))) {
		refuse(
			"budget.payer-unidentified",
			"charged CI leases require a pinned provider and native account",
		);
		return undefined;
	}
	const minutes = account.maxRuntimeMinutes + account.startupMinutes;
	const held = active.reduce((sum, lease) => sum + lease.reservedPaidMicros, 0);
	const spent =
		account.spentMicros +
		settled
			.filter(
				(lease) =>
					!account.usageObservedAt ||
					shouldCountLocalUsage(lease, account.usageObservedAt),
			)
			.reduce((sum, lease) => sum + lease.paidMicros, 0);
	const providerAccounting = account.offers.map((offer) => {
		const same = (lease: Lease) =>
			lease.provider === offer.provider &&
			lease.providerAccountId === offer.providerAccountId;
		const reserved = leases.filter(
			(lease) => same(lease) && ACTIVE_STATES.has(lease.state),
		);
		const used = leases.filter(
			(lease) => same(lease) && lease.state === "completed",
		);
		const providerSpent =
			offer.spentMicros +
			used
				.filter((lease) => shouldCountLocalUsage(lease, offer.observedAt))
				.reduce((sum, lease) => sum + lease.paidMicros, 0) +
			reserved.reduce((sum, lease) => sum + lease.reservedPaidMicros, 0);
		return { offer, reserved, used, providerSpent };
	});
	const providerExposures = new Map(
		providerAccounting.map(({ offer, providerSpent }) => [
			ciPayerId(offer),
			providerSpent,
		]),
	);
	const passedOver: RunnerRouteSkip[] = [];
	const busy = new Set<string>();
	const pass = (offer: Offer, reason: RunnerSkipReason, detail: string) => {
		passedOver.push(
			create(RunnerRouteSkipSchema, {
				key: offer.provider,
				reason,
				detail: `offer ${offer.id}: ${detail}`,
			}),
		);
		return [];
	};
	const candidates = providerAccounting.flatMap(
		({ offer: configured, reserved, used, providerSpent }) => {
			const provider = options.providers.get(configured.provider);
			if (!provider)
				return pass(configured, "offer_unusable", "no such provider here");
			if (!configured.enabled) {
				const off = options.switchedOff?.(configured.id);
				return pass(
					configured,
					off?.reason ?? "offer_unusable",
					off?.detail ?? "it is turned off",
				);
			}
			let offer: Offer;
			try {
				offer = offerAtCommercialTerms(configured, now, minutes);
			} catch (error) {
				refuse(
					"offer.commercial-terms-unusable",
					error instanceof Error ? error.message : "invalid commercial terms",
					configured.id,
				);
				return pass(
					configured,
					"offer_unusable",
					"its commercial terms do not cover this job",
				);
			}
			try {
				provider.validateOffer(offer);
			} catch {
				return pass(offer, "offer_unusable", "its provider rejects it");
			}
			if (!offer.backend || !offer.bridgeAcknowledged)
				return pass(offer, "offer_unusable", "it is not set up");
			if (
				!ciUsageAtOrBefore(offer.observedAt, now) ||
				!ciUsageAtOrBefore(now, offer.validUntil, minutes * 60000)
			)
				return pass(
					offer,
					"offer_unusable",
					"its price is not confirmed for the whole job",
				);
			const machine = options.machineOf?.(offer);
			const shortfall = machine && machineShortfall(options.machine, machine);
			if (shortfall) {
				refuse("offer.machine-too-small", shortfall, offer.id);
				return pass(offer, "no_size", shortfall);
			}
			if (reserved.length >= offer.concurrency) {
				busy.add(offer.id);
				return pass(
					offer,
					"offer_full",
					`${reserved.length} of ${offer.concurrency} in use`,
				);
			}
			let free = 0;
			let reservedFree = 0;
			let paid: number;
			let sandboxReservedAllowance: SandboxAllowance | undefined;
			if (offer.backend === "sandbox") {
				if (
					!offer.sandboxPricing ||
					offer.freeMinutes !== 0 ||
					(offer.sandboxPricing.proxyVmRequired &&
						offer.priceMicrosPerMinute !== 0)
				)
					return pass(offer, "offer_unusable", "its sandbox price is invalid");
				if (
					offer.sandboxAllowance &&
					(reserved.some((lease) => !lease.sandboxReservedAllowance) ||
						used.some(
							(lease) =>
								shouldCountLocalUsage(lease, offer.observedAt) &&
								!lease.sandboxUsedAllowance,
						))
				)
					return pass(
						offer,
						"offer_unusable",
						"its remaining sandbox allowance is unknown",
					);
				const extraMs = offer.sandboxPricing.proxyVmRequired
					? offer.sandboxPricing.proxyVmExtraMs
					: 0;
				if (
					!ciUsageAtOrBefore(now, offer.validUntil, minutes * 60000 + extraMs)
				)
					return pass(
						offer,
						"offer_unusable",
						"its price is not confirmed for the whole job",
					);
				try {
					const quote = sandboxReservationQuote(
						offer.sandboxPricing,
						minutes,
						offer.priceMicrosPerMinute,
						offer.sandboxAllowance,
						[
							...reserved.flatMap((lease) =>
								lease.sandboxReservedAllowance
									? [lease.sandboxReservedAllowance]
									: [],
							),
							...used
								.filter((lease) =>
									shouldCountLocalUsage(lease, offer.observedAt),
								)
								.flatMap((lease) =>
									lease.sandboxUsedAllowance
										? [lease.sandboxUsedAllowance]
										: [],
								),
						],
					);
					paid = quote.paidMicros;
					sandboxReservedAllowance = quote.reservedAllowance;
				} catch {
					return pass(offer, "offer_unusable", "its cost cannot be computed");
				}
			} else {
				try {
					({ free, reservedFree, paid } = offerMinuteQuote(
						offer,
						leases,
						minutes,
					));
				} catch {
					return pass(offer, "offer_unusable", "its cost cannot be computed");
				}
			}
			if (spent + held + paid > account.budgetMicros)
				return pass(
					offer,
					"budget_limit",
					`it costs ${usd(paid)}, and ${usd(spent + held)} of the account budget of ${usd(account.budgetMicros)} is spent or held`,
				);
			if (providerSpent + paid > offer.budgetMicros)
				return pass(
					offer,
					"budget_limit",
					`it costs ${usd(paid)}, and ${usd(providerSpent)} of its budget of ${usd(offer.budgetMicros)} is spent or held`,
				);
			if (common) {
				const durationMs =
					minutes * 60000 +
					(offer.sandboxPricing?.proxyVmRequired
						? offer.sandboxPricing.proxyVmExtraMs
						: 0);
				if (
					common.periodKind === "fixed-window" &&
					(common.periodEndsAtMs === undefined ||
						ciUsageCeilingMs(now) + durationMs > common.periodEndsAtMs)
				) {
					refuse(
						"budget.period-uncovered",
						"CI host duration extends beyond the funded period",
						offer.id,
					);
					return pass(
						offer,
						"budget_limit",
						"the job could outlast the funded period",
					);
				}
				const measurements = [
					{ key: "work.cost", unit: "USD.micros", value: paid },
					{ key: "work.duration", unit: "ms", value: durationMs },
					{ key: "work.concurrent", unit: "count", value: active.length + 1 },
					...[...providerExposures].map(([target, value]) => ({
						key: "provider.cost",
						unit: "USD.micros",
						target,
						value: value + (target === ciPayerId(offer) ? paid : 0),
					})),
					...(options.attempt !== undefined
						? [{ key: "ci.attempts", unit: "count", value: options.attempt }]
						: []),
					...(options.queueDurationMs !== undefined
						? [
								{
									key: "ci.queue.duration",
									unit: "ms",
									value: options.queueDurationMs,
								},
							]
						: []),
				];
				const verdict = evaluateBudgetPolicy(common, {
					workload: "ci",
					tenantId: common.tenantId,
					budgetId: common.budgetId,
					periodId: common.periodId,
					policyRevision: String(common.revision),
					nowMs: Date.parse(now),
					costBoundMicros: paid,
					exposureMicros: spent + held,
					boundKind: "conservative",
					phase: options.phase ?? "admit",
					measurements,
				});
				if (!verdict.ok) {
					refuse(verdict.code, verdict.reason, offer.id);
					return pass(offer, "budget_limit", verdict.reason);
				}
			}
			return [{ offer, free, reservedFree, paid, sandboxReservedAllowance }];
		},
	);
	const cost = (
		candidate: (typeof candidates)[number],
	): CiRoutingCandidateCost => ({
		paidMicros: candidate.paid,
		freeMinutes: candidate.reservedFree,
		sandboxReservedAllowance: candidate.sandboxReservedAllowance,
	});
	const isUnhealthy = (offer: Offer) =>
		options.unhealthyOfferIds?.has(offer.id) === true;
	const healthy = candidates.filter(({ offer }) => !isUnhealthy(offer));
	if (
		!healthy.length &&
		candidates.length &&
		providerAccounting.some(
			({ offer }) => busy.has(offer.id) && !isUnhealthy(offer),
		)
	) {
		refuse(
			"offer.unhealthy",
			"only offers that have stopped starting jobs are free; a working one is busy",
		);
		return undefined;
	}
	if (healthy.length)
		for (const { offer } of candidates)
			if (isUnhealthy(offer))
				pass(offer, "provider_unhealthy", "it has stopped starting jobs");
	const prioritized = (healthy.length ? healthy : candidates).sort(
		(left, right) =>
			compareCiRoutingCandidates(cost(left), cost(right), strategy),
	);
	const best = prioritized[0];
	if (!best) return undefined;
	const eligible = prioritized.filter(
		(candidate) =>
			compareCiRoutingCandidates(cost(candidate), cost(best), strategy) === 0,
	);
	const decision = decideDispatch({
		objective: strategy,
		category: "runner",
		dispatchId: "ci-route",
		units: minutes,
		registry: createDispatcherRegistry(
			eligible.map((candidate) => ({
				providerId: candidate.offer.id,
				category: "runner",
			})),
		),
		ledgerView: {
			view: "CreditLedgerView",
			seq: 0,
			accounts: eligible.map((candidate) => ({
				providerId: candidate.offer.id,
				dimension: "runner.minutes",
				freeHeadroom: candidate.free,

				listUnitCost:
					candidate.offer.backend === "sandbox"
						? candidate.paid / minutes
						: candidate.offer.priceMicrosPerMinute,
			})),
		},
	});
	const selected = ciRouteFromDecision(
		decision,
		eligible,
		minutes,
		common?.enforcement === "strict",
	);
	const terms = (candidate: (typeof candidates)[number]) =>
		candidate.sandboxReservedAllowance
			? `${usd(candidate.paid)} after its included sandbox allowance`
			: `${usd(candidate.paid)} and ${candidate.reservedFree} included minutes`;
	const rankedAgainst = (winner: Offer) => {
		const chosen = prioritized.find(
			(candidate) => candidate.offer.id === winner.id,
		);
		for (const candidate of prioritized)
			if (chosen && candidate !== chosen)
				pass(
					candidate.offer,
					"ranked_lower",
					`${terms(candidate)}, against ${terms(chosen)}`,
				);
		return passedOver;
	};
	return selected && { ...selected, passedOver: rankedAgainst(selected.offer) };
}

export function providerOffer(
	account: Account,
	lease: Lease,
	providers: CiProviderRegistry,
): Offer {
	const offer = account.offers.find(
		(candidate) =>
			candidate.id === lease.offerId &&
			providers.has(lease.provider) &&
			hasCiPayer(lease) &&
			candidate.provider === lease.provider &&
			candidate.providerAccountId === lease.providerAccountId,
	);
	if (!offer) throw new Error("lease offer missing from configuration");
	try {
		return offerAtCommercialTerms(
			offer,
			lease.createdAt,
			lease.reservedMinutes,
		);
	} catch {
		return offer;
	}
}
