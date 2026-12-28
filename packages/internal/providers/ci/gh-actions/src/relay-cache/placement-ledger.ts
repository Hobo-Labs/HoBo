import { create } from "@bufbuild/protobuf";
import {
	ACTIVE_STATES,
	type Account,
	ciPayerId,
	countsForProviderHealth,
	hasCiPayer,
	type Lease,
	LeaseSchema,
	monthStartMs,
	newProviderHealth,
	type Offer,
	OfferSchema,
	offerAtCommercialTerms,
	offerMinuteQuote,
	type ProviderHealth,
	ProviderHealthRecordSchema,
	type ProviderHealthState,
	type ProviderOutcome,
	parseProviderHealthRecord,
	providerHealthKey,
	providerHealthOf,
	providerHealthRecord,
	providerHealthState,
	providerOutcomeOfJob,
	recordProviderOutcome,
	route,
	runnerProviderOfLabel,
	SandboxAllowanceSchema,
	startProviderTrial,
	usageBeyondReport,
} from "@hobo/ci-core";
import { ciUsageAtOrBefore } from "@hobo/ci-core/store";
import { githubRunnerCatalog } from "@hobo/ci-runner-catalog/runner-order";
import { minorUnits } from "@hobo/core/measure";
import { allocationQuote } from "@hobo/economics-pricing/allocation";
import {
	type RelayCacheInflight,
	type RelayCacheInflightEntry,
	type RelayCacheLabelHold,
	RelayCacheLabelHoldSchema,
	type RelayCacheOfferUsage,
	RelayCacheOfferUsageSchema,
} from "../_generated/relay_cache_pb.js";
import { hostedOfferLabel, isGithubStandardLabel } from "../label-offer.js";
import {
	githubCiProviders,
	hostedRunnerAdapters,
} from "../provider-contracts.js";
import type { ProviderRefusal } from "../provider-routing.js";
import { parseRelayJobKey } from "./lease-id.js";
import { decodeRecord, encodeRecord } from "./records.js";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const HOURLY_USAGE_MS = 2 * DAY_MS;
const LABEL_HOLD_MAX_AGE_MS = DAY_MS;
const MAX_HEALTH_RECORDS = 200;
const MAX_LABEL_HOLDS = 1000;
const MAX_SETTLED_LABEL_JOBS = 500;
const BILLING_LAG_MS = DAY_MS;

export type LabelJobObservation = Readonly<{
	accountId: string;
	jobKey: string;
	runId: number;
	labels: readonly string[];
	status: "queued" | "in_progress" | "completed";
	startedAt: string | undefined;
	completedAt: string | undefined;
	publicRepository: boolean;
}>;

export type PlacementUse = Readonly<{
	nowMs: number;
	heldBefore?: string;
	reportedMicros?: ReadonlyMap<string, number>;
}>;

export function labelRoutedOffer(
	account: Account,
	labels: readonly string[],
	runId: number,
): Offer | undefined {
	const asked = new Set(labels.map((label) => label.trim().toLowerCase()));
	return account.offers
		.filter((offer) => {
			if (offer.backend !== "gh-actions" || !hasCiPayer(offer)) return false;
			const label =
				hostedRunnerAdapters
					.get(offer.provider)
					?.hostLabel(offer.runsOn, runId) ?? offer.runsOn;
			return asked.has(label.toLowerCase());
		})
		.sort(
			(left, right) =>
				Number(right.enabled) - Number(left.enabled) ||
				left.id.localeCompare(right.id),
		)[0];
}

export function entryLease(
	accountId: string,
	entry: RelayCacheInflightEntry,
): Lease {
	const job = parseRelayJobKey(entry.jobKey);
	return create(LeaseSchema, {
		id: entry.leaseId,
		accountId,
		offerId: entry.offerId,
		provider: entry.provider,
		providerAccountId: entry.providerAccountId,
		runsOn: entry.runsOn,
		reservedPaidMicros: entry.reservedPaidMicros,
		reservedFreeMinutes: entry.reservedFreeMinutes,
		reservedMinutes: entry.reservedMinutes,
		sandboxReservedAllowance: entry.sandboxReservedAllowanceJson
			? decodeRecord(SandboxAllowanceSchema, entry.sandboxReservedAllowanceJson)
			: undefined,
		state: "reserved",
		repositoryId: job.repositoryId,
		jobId: job.jobId,
		runAttempt: job.runAttempt,
		createdAt: entry.createdAt,
	});
}

function unlistedOffer(labels: readonly string[]): Offer | undefined {
	for (const label of labels) {
		const provider = runnerProviderOfLabel(githubRunnerCatalog, label);
		if (!provider || !githubRunnerCatalog.hosted.has(provider)) continue;
		return create(OfferSchema, {
			id: `unlisted:${provider}`,
			provider,
			runsOn: hostedOfferLabel(label),
		});
	}
	return undefined;
}

function holdLease(
	accountId: string,
	hold: RelayCacheLabelHold,
	closed: boolean,
): Lease {
	const job = parseRelayJobKey(hold.jobKey);
	return create(LeaseSchema, {
		id: `label:${hold.jobKey}`,
		accountId,
		offerId: hold.offerId,
		provider: hold.provider,
		providerAccountId: hold.providerAccountId,
		runsOn: hold.runsOn,
		repositoryId: job.repositoryId,
		jobId: job.jobId,
		actualJobId: job.jobId,
		runAttempt: job.runAttempt,
		state: closed ? "uncertain" : "running",
		reservedMinutes: hold.reservedMinutes,
		reservedFreeMinutes: hold.reservedFreeMinutes,
		reservedPaidMicros: hold.reservedPaidMicros,
		createdAt: hold.observedAt,
	});
}

function usageLease(accountId: string, usage: RelayCacheOfferUsage): Lease {
	return create(LeaseSchema, {
		id: `usage:${JSON.stringify([accountId, usage.offerId, ciPayerId(usage), usage.completedAt])}`,
		accountId,
		offerId: usage.offerId,
		provider: usage.provider,
		providerAccountId: usage.providerAccountId,
		state: "completed",
		billedMinutes: usage.billedMinutes,
		billedFreeMinutes: usage.billedFreeMinutes,
		paidMicros: usage.paidMicros,
		usageCompletedAt: usage.completedAt,
		settledAt: usage.completedAt,
	});
}

function isLapsed(hold: RelayCacheLabelHold, nowMs: number): boolean {
	return (
		nowMs - Date.parse(hold.startedAt || hold.queuedAt) >= LABEL_HOLD_MAX_AGE_MS
	);
}

export function observedUse(
	record: RelayCacheInflight,
	{ nowMs, heldBefore, reportedMicros }: PlacementUse,
): Lease[] {
	const limit = heldBefore ? Date.parse(heldBefore) : Number.POSITIVE_INFINITY;
	const usage = new Map<string, Lease[]>();
	for (const entry of record.usage) {
		const completedAtMs = Date.parse(entry.completedAt);
		if (completedAtMs > limit || completedAtMs < monthStartMs(nowMs)) continue;
		const payer = ciPayerId(entry);
		usage.set(payer, [
			...(usage.get(payer) ?? []),
			usageLease(record.accountId, entry),
		]);
	}
	return [
		...record.labelHolds
			.filter(
				(hold) =>
					hasCiPayer(hold) &&
					Date.parse(hold.observedAt) <= limit &&
					!isLapsed(hold, nowMs),
			)
			.map((hold) =>
				holdLease(
					record.accountId,
					hold,
					record.closedLabelJobs.includes(hold.jobKey),
				),
			),
		...[...usage].flatMap(([payer, leases]) => {
			const isUnbilled = (lease: Lease) =>
				nowMs - Date.parse(lease.usageCompletedAt) < BILLING_LAG_MS;
			return [
				...usageBeyondReport(
					leases.filter((lease) => !isUnbilled(lease)),
					reportedMicros?.get(payer) ?? 0,
				),
				...leases.filter(isUnbilled),
			];
		}),
	];
}

function termsInForce(offer: Offer, at: string, minutes: number): Offer {
	try {
		return offerAtCommercialTerms(offer, at, minutes);
	} catch {
		const { commercialTerms } = offer;
		if (!commercialTerms) return offer;
		const { externalUsage: _, ...rates } = commercialTerms;
		try {
			const rated = offerAtCommercialTerms(
				{ ...offer, commercialTerms: rates },
				at,
				minutes,
			);
			return { ...rated, freeMinutes: 0 };
		} catch {
			return { ...offer, freeMinutes: 0 };
		}
	}
}

function quoted(
	offer: Offer,
	leases: readonly Lease[],
	minutes: number,
	at: string,
	publicRepository: boolean,
) {
	if (
		publicRepository &&
		offer.provider === "github" &&
		isGithubStandardLabel(offer.runsOn)
	)
		return {
			free: 0,
			paid: 0,
			priceMicrosPerMinute: 0,
			freeValidUntil: offer.validUntil,
		};
	const terms = termsInForce(offer, at, minutes);
	const { reservedFree, paid } = offerMinuteQuote(terms, leases, minutes);
	return {
		free: reservedFree,
		paid,
		priceMicrosPerMinute: terms.priceMicrosPerMinute,
		freeValidUntil: terms.validUntil,
	};
}

function addUsage(
	record: RelayCacheInflight,
	next: RelayCacheOfferUsage,
	account: Account | undefined,
	nowMs: number,
): void {
	const bucket = (usage: RelayCacheOfferUsage) => {
		const atMs = Date.parse(usage.completedAt);
		const width = nowMs - atMs < HOURLY_USAGE_MS ? HOUR_MS : DAY_MS;
		const payer = ciPayerId(usage);
		const offer = account?.offers.find((entry) => ciPayerId(entry) === payer);
		const readingsPassed = [offer?.observedAt, account?.usageObservedAt].map(
			(readAt) => !readAt || atMs >= Date.parse(readAt),
		);
		return JSON.stringify([
			usage.offerId,
			payer,
			width,
			Math.floor(atMs / width),
			...readingsPassed,
		]);
	};
	const merged = new Map<string, RelayCacheOfferUsage>();
	for (const usage of [...record.usage, next]) {
		if (Date.parse(usage.completedAt) < monthStartMs(nowMs)) continue;
		const key = bucket(usage);
		const kept = merged.get(key);
		if (!kept) {
			merged.set(key, usage);
			continue;
		}
		kept.billedMinutes += usage.billedMinutes;
		kept.billedFreeMinutes += usage.billedFreeMinutes;
		kept.paidMicros += usage.paidMicros;
		if (Date.parse(usage.completedAt) > Date.parse(kept.completedAt))
			kept.completedAt = usage.completedAt;
	}
	record.usage = [...merged.values()].sort(
		(left, right) =>
			Date.parse(left.completedAt) - Date.parse(right.completedAt),
	);
}

export function settleLeaseUsage(
	record: RelayCacheInflight,
	lease: Lease,
	account: Account | undefined,
): void {
	const completedAt = lease.usageCompletedAt || lease.settledAt;
	if (!completedAt) return;
	if (lease.sandboxPricing || !hasCiPayer(lease)) return;
	if (lease.billedFreeMinutes <= 0 && lease.paidMicros <= 0) return;
	addUsage(
		record,
		create(RelayCacheOfferUsageSchema, {
			offerId: lease.offerId,
			provider: lease.provider,
			providerAccountId: lease.providerAccountId,
			completedAt,
			billedMinutes: lease.billedMinutes,
			billedFreeMinutes: lease.billedFreeMinutes,
			paidMicros: lease.paidMicros,
		}),
		account,
		Date.parse(lease.settledAt || completedAt),
	);
}

function offerHealthKey(offer: Pick<Offer, "provider" | "runsOn">): string {
	return providerHealthKey(offer.provider, offer.runsOn);
}

function healthOf(record: RelayCacheInflight, key: string): ProviderHealth {
	const found = record.offerHealthJson
		.map(parseProviderHealthRecord)
		.find((entry) => entry.key === key);
	return found ? providerHealthOf(found) : newProviderHealth();
}

function keepHealth(
	record: RelayCacheInflight,
	key: string,
	health: ProviderHealth,
): void {
	record.offerHealthJson = [
		...record.offerHealthJson
			.filter((json) => parseProviderHealthRecord(json).key !== key)
			.slice(0, MAX_HEALTH_RECORDS - 1),
		...(health.outcomes.length
			? [
					encodeRecord(
						ProviderHealthRecordSchema,
						providerHealthRecord(key, health),
					),
				]
			: []),
	].sort();
}

function noteOutcome(
	record: RelayCacheInflight,
	offer: Pick<Offer, "provider" | "runsOn">,
	queuedAtMs: number,
	outcome: ProviderOutcome,
): void {
	const key = offerHealthKey(offer);
	const health = healthOf(record, key);
	if (countsForProviderHealth(health, { queuedAtMs }, outcome))
		keepHealth(record, key, recordProviderOutcome(health, outcome));
}

export function noteOverduePickups(
	record: RelayCacheInflight,
	nowMs: number,
): boolean {
	const overdue = [
		...record.labelHolds
			.filter((hold) => !hold.startedAt && !hold.pickupMissed)
			.map((hold) => ({
				offer: hold,
				queuedAt: hold.queuedAt,
				settle: () => {
					hold.pickupMissed = true;
				},
			})),
		...record.entries
			.filter((entry) => entry.launchRequestedAt)
			.map((entry) => ({
				offer: entry,
				queuedAt: entry.launchRequestedAt,
				settle: () => {
					entry.launchRequestedAt = "";
				},
			})),
	]
		.flatMap(({ queuedAt, ...pickup }) => {
			const queuedAtMs = Date.parse(queuedAt);
			const outcome = providerOutcomeOfJob({ queuedAtMs }, nowMs);
			return outcome ? [{ ...pickup, queuedAtMs, outcome }] : [];
		})
		.sort((left, right) => left.outcome.atMs - right.outcome.atMs);
	for (const { offer, queuedAtMs, outcome, settle } of overdue) {
		noteOutcome(record, offer, queuedAtMs, outcome);
		settle();
	}
	return overdue.length > 0;
}

export type LaunchFact = "requested" | "started" | "failed" | "withdrawn";

export function noteLaunch(
	record: RelayCacheInflight,
	entry: RelayCacheInflightEntry,
	fact: LaunchFact,
	at: string,
): boolean {
	if (fact === "requested") {
		entry.launchRequestedAt = at;
		return true;
	}
	const requestedAt = entry.launchRequestedAt;
	if (fact !== "started" && !requestedAt) return false;
	if (fact === "withdrawn") {
		entry.launchRequestedAt = "";
		return true;
	}
	noteOutcome(record, entry, Date.parse(requestedAt || at), {
		atMs: Date.parse(at),
		started: fact === "started",
	});
	entry.launchRequestedAt = "";
	return true;
}

export function offerHealthState(
	record: RelayCacheInflight,
	offer: Pick<Offer, "provider" | "runsOn">,
	nowMs: number,
): ProviderHealthState {
	return providerHealthState(healthOf(record, offerHealthKey(offer)), nowMs);
}

export function unhealthyOfferIds(
	record: RelayCacheInflight,
	offers: readonly Offer[],
	nowMs: number,
): ReadonlySet<string> {
	return new Set(
		offers
			.filter((offer) => offerHealthState(record, offer, nowMs) === "unhealthy")
			.map(({ id }) => id),
	);
}

export function labelOfferRefusal(
	account: Account,
	offer: Offer,
	leases: readonly Lease[],
	nowMs: number,
): ProviderRefusal | undefined {
	const inUse = leases.filter(
		(lease) =>
			lease.provider === offer.provider &&
			lease.providerAccountId === offer.providerAccountId &&
			ACTIVE_STATES.has(lease.state),
	).length;
	if (inUse >= offer.concurrency)
		return {
			reason: "offer_full",
			detail: `${inUse} of ${offer.concurrency} in use`,
		};
	const affordable = route(
		{
			...account,
			...(account.budgetPolicy
				? {
						budgetPolicy: {
							...account.budgetPolicy,
							enforcement: "conservative",
						},
					}
				: undefined),
			offers: account.offers.map((entry) => ({
				...entry,
				enabled: entry.id === offer.id,
				bridgeAcknowledged: true,
			})),
		},
		leases,
		new Date(nowMs).toISOString(),
		{ providers: githubCiProviders, attempt: 1, queueDurationMs: 0 },
	);
	return affordable
		? undefined
		: {
				reason: "budget_limit",
				detail: "its price is not confirmed or its budget is spent or held",
			};
}

export function startTrialIfDue(
	record: RelayCacheInflight,
	offer: Pick<Offer, "provider" | "runsOn">,
	nowMs: number,
): boolean {
	if (offerHealthState(record, offer, nowMs) !== "trial") return false;
	const key = offerHealthKey(offer);
	keepHealth(record, key, startProviderTrial(healthOf(record, key), nowMs));
	return true;
}

function closeLabelJob(record: RelayCacheInflight, jobKey: string): void {
	record.closedLabelJobs = [
		...record.closedLabelJobs.filter((key) => key !== jobKey),
		jobKey,
	].slice(-MAX_SETTLED_LABEL_JOBS);
}

function settlementQuote(
	record: RelayCacheInflight,
	offer: Offer | undefined,
	held: RelayCacheLabelHold | undefined,
	minutes: number,
	startedAt: string,
	completedAt: string,
	publicRepository: boolean,
	at: string,
) {
	if (held?.priceMicrosPerMinute !== undefined && hasCiPayer(held)) {
		const quote = allocationQuote(
			held.freeValidUntil && ciUsageAtOrBefore(completedAt, held.freeValidUntil)
				? held.reservedFreeMinutes
				: 0,
			[],
			minutes,
			minorUnits(held.priceMicrosPerMinute),
		);
		return {
			payer: held,
			offerId: held.offerId,
			free: quote.reservedFree,
			paid: quote.paid,
		};
	}
	if (!offer) return;
	const { free, paid } = quoted(
		offer,
		[
			...record.entries.map((entry) => entryLease(record.accountId, entry)),
			...observedUse(record, { nowMs: Date.parse(at) }),
		],
		minutes,
		startedAt,
		publicRepository,
	);

	return { payer: offer, offerId: offer.id, free, paid };
}

function billableRun(job: LabelJobObservation) {
	const { startedAt, completedAt } = job;
	if (job.status !== "completed" || !startedAt || !completedAt) return;
	const minutes = Math.ceil(
		(Date.parse(completedAt) - Date.parse(startedAt)) / MINUTE_MS,
	);
	if (minutes > 0) return { ...job, startedAt, completedAt, minutes };
}

function settleLabelJob(
	record: RelayCacheInflight,
	account: Account,
	offer: Offer | undefined,
	held: RelayCacheLabelHold | undefined,
	job: NonNullable<ReturnType<typeof billableRun>>,
	at: string,
): void {
	if (offer && !hasCiPayer(offer)) return;
	const { minutes } = job;
	const charge = settlementQuote(
		record,
		offer,
		held,
		minutes,
		job.startedAt,
		job.completedAt,
		job.publicRepository,
		at,
	);
	if (!charge) return;
	const { payer, offerId, free, paid } = charge;
	if (!Number.isSafeInteger(paid)) throw new Error("unsafe settlement cost");
	addUsage(
		record,
		create(RelayCacheOfferUsageSchema, {
			offerId,
			provider: payer.provider,
			providerAccountId: payer.providerAccountId,
			completedAt: job.completedAt,
			billedMinutes: minutes,
			billedFreeMinutes: free,
			paidMicros: paid,
		}),
		account,
		Date.parse(at),
	);
	record.settledLabelJobs = [...record.settledLabelJobs, job.jobKey].slice(
		-MAX_SETTLED_LABEL_JOBS,
	);
}

function withdrawMiss(
	record: RelayCacheInflight,
	hold: RelayCacheLabelHold,
	startedAt: string,
	nowMs: number,
): void {
	const miss = providerOutcomeOfJob(
		{ queuedAtMs: Date.parse(hold.queuedAt) },
		nowMs,
	);
	if (!hold.pickupMissed || !miss || Date.parse(startedAt) > miss.atMs) return;
	const key = offerHealthKey(hold);
	const { outcomes } = healthOf(record, key);
	const wrong = outcomes.findIndex(
		({ atMs, started }) => !started && atMs === miss.atMs,
	);
	if (wrong < 0) return;
	keepHealth(
		record,
		key,
		outcomes
			.filter((_, index) => index !== wrong)
			.reduce(
				(health: ProviderHealth, outcome) =>
					recordProviderOutcome(health, outcome),
				newProviderHealth(),
			),
	);
}

const labelTransitions = {
	unseen: { queue: "reserve", start: "reserve", close: "close", bill: "close" },
	queued: { queue: "ignore", start: "start", close: "close", bill: "close" },
	running: { queue: "ignore", start: "ignore", close: "close", bill: "close" },
	closed: { queue: "ignore", start: "ignore", close: "ignore", bill: "close" },
	settled: {
		queue: "ignore",
		start: "ignore",
		close: "ignore",
		bill: "ignore",
	},
} as const;

function labelState(
	record: RelayCacheInflight,
	jobKey: string,
	current: RelayCacheLabelHold | undefined,
	archived: RelayCacheLabelHold | undefined,
): keyof typeof labelTransitions {
	if (record.settledLabelJobs.includes(jobKey)) return "settled";
	if (record.closedLabelJobs.includes(jobKey) || (!current && archived))
		return "closed";
	if (!current) return "unseen";
	return current.startedAt ? "running" : "queued";
}

export function observeLabelJob(
	record: RelayCacheInflight,
	account: Account,
	job: LabelJobObservation,
	at: string,
	archived?: RelayCacheLabelHold,
): boolean {
	const nowMs = Date.parse(at);
	const current = record.labelHolds.find((hold) => hold.jobKey === job.jobKey);
	const state = labelState(record, job.jobKey, current, archived);
	const run = billableRun(job);
	const event = run
		? "bill"
		: job.status === "completed"
			? "close"
			: job.startedAt
				? "start"
				: "queue";
	const action = labelTransitions[state][event];
	if (action === "ignore") return false;
	const held = current ?? archived;
	const offer =
		held && hasCiPayer(held)
			? account.offers.find(
					(entry) =>
						entry.backend === "gh-actions" &&
						entry.runsOn === held.runsOn &&
						ciPayerId(entry) === ciPayerId(held),
				)
			: (labelRoutedOffer(account, job.labels, job.runId) ??
				unlistedOffer(job.labels));
	const source = held ?? offer;
	if (!source) return false;
	if (job.startedAt && !held?.startedAt) {
		if (held) withdrawMiss(record, held, job.startedAt, nowMs);
		noteOutcome(record, source, Date.parse(held?.queuedAt ?? job.startedAt), {
			atMs: Date.parse(job.startedAt),
			started: true,
		});
	}
	if (action === "close") {
		if (held && !job.startedAt && !held.pickupMissed) {
			const queuedAtMs = Date.parse(held.queuedAt);
			const outcome = providerOutcomeOfJob(
				{ queuedAtMs },
				Date.parse(job.completedAt ?? at),
			);
			if (outcome) noteOutcome(record, source, queuedAtMs, outcome);
		}
		if (
			run &&
			held &&
			hasCiPayer(held) &&
			held.priceMicrosPerMinute === undefined &&
			!offer
		) {
			held.startedAt ||= run.startedAt;
		} else {
			record.labelHolds = record.labelHolds.filter((hold) => hold !== held);
		}
		closeLabelJob(record, job.jobKey);
		if (run) settleLabelJob(record, account, offer, held, run, at);
		return true;
	}
	if (action === "start") {
		if (!held || !job.startedAt) return false;
		held.startedAt = job.startedAt;
		return true;
	}
	if (!offer) return false;
	const minutes = account.maxRuntimeMinutes + account.startupMinutes;
	const { free, paid, priceMicrosPerMinute, freeValidUntil } = hasCiPayer(offer)
		? quoted(
				offer,
				[
					...record.entries.map((entry) => entryLease(record.accountId, entry)),
					...observedUse(record, { nowMs: Date.parse(at) }),
				],
				minutes,
				at,
				job.publicRepository,
			)
		: { free: 0, paid: 0, priceMicrosPerMinute: undefined, freeValidUntil: "" };
	record.labelHolds = [
		...record.labelHolds,
		create(RelayCacheLabelHoldSchema, {
			jobKey: job.jobKey,
			offerId: offer.id,
			provider: offer.provider,
			providerAccountId: offer.providerAccountId,
			runsOn: offer.runsOn,
			queuedAt: at,
			startedAt: job.startedAt ?? "",
			observedAt: at,
			reservedMinutes: minutes,
			reservedFreeMinutes: free,
			reservedPaidMicros: paid,
			...(priceMicrosPerMinute !== undefined && {
				priceMicrosPerMinute,
				freeValidUntil,
			}),
		}),
	].slice(-MAX_LABEL_HOLDS);
	return true;
}
