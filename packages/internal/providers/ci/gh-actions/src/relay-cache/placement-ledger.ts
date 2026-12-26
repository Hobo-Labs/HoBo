import { create } from "@bufbuild/protobuf";
import {
	ACTIVE_STATES,
	type Account,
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
import { githubRunnerCatalog } from "@hobo/ci-runner-catalog/runner-order";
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
const REPEATED_DELIVERY_MS = HOUR_MS;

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

function holdLease(accountId: string, hold: RelayCacheLabelHold): Lease {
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
		state: "running",
		reservedMinutes: hold.reservedMinutes,
		reservedFreeMinutes: hold.reservedFreeMinutes,
		reservedPaidMicros: hold.reservedPaidMicros,
		createdAt: hold.observedAt,
	});
}

function usageLease(accountId: string, usage: RelayCacheOfferUsage): Lease {
	return create(LeaseSchema, {
		id: `usage:${usage.offerId}:${usage.completedAt}`,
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
		usage.set(entry.offerId, [
			...(usage.get(entry.offerId) ?? []),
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
			.map((hold) => holdLease(record.accountId, hold)),
		...[...usage].flatMap(([offerId, leases]) => {
			const isUnbilled = (lease: Lease) =>
				nowMs - Date.parse(lease.usageCompletedAt) < BILLING_LAG_MS;
			return [
				...usageBeyondReport(
					leases.filter((lease) => !isUnbilled(lease)),
					reportedMicros?.get(offerId) ?? 0,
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
		return { free: 0, paid: 0 };
	const { reservedFree, paid } = offerMinuteQuote(
		termsInForce(offer, at, minutes),
		leases,
		minutes,
	);
	return { free: reservedFree, paid };
}

function addUsage(
	record: RelayCacheInflight,
	next: RelayCacheOfferUsage,
	account: Account | undefined,
	nowMs: number,
): void {
	const bucket = ({ completedAt, offerId }: RelayCacheOfferUsage) => {
		const atMs = Date.parse(completedAt);
		const width = nowMs - atMs < HOURLY_USAGE_MS ? HOUR_MS : DAY_MS;
		const offer = account?.offers.find(({ id }) => id === offerId);
		const readingsPassed = [offer?.observedAt, account?.usageObservedAt].map(
			(readAt) => !readAt || atMs >= Date.parse(readAt),
		);
		return [width, Math.floor(atMs / width), ...readingsPassed].join(":");
	};
	const merged = new Map<string, RelayCacheOfferUsage>();
	for (const usage of [...record.usage, next]) {
		if (Date.parse(usage.completedAt) < monthStartMs(nowMs)) continue;
		const key = `${usage.offerId}:${bucket(usage)}`;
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

function settleLabelJob(
	record: RelayCacheInflight,
	account: Account,
	offer: Offer,
	job: LabelJobObservation,
	at: string,
): void {
	if (!hasCiPayer(offer) || !job.startedAt || !job.completedAt) return;
	const minutes = Math.ceil(
		(Date.parse(job.completedAt) - Date.parse(job.startedAt)) / MINUTE_MS,
	);
	if (!(minutes > 0)) return;
	record.settledLabelJobs = [...record.settledLabelJobs, job.jobKey].slice(
		-MAX_SETTLED_LABEL_JOBS,
	);
	const { free, paid } = quoted(
		offer,
		[
			...record.entries.map((entry) => entryLease(record.accountId, entry)),
			...observedUse(record, { nowMs: Date.parse(at) }),
		],
		minutes,
		job.startedAt,
		job.publicRepository,
	);
	addUsage(
		record,
		create(RelayCacheOfferUsageSchema, {
			offerId: offer.id,
			provider: offer.provider,
			providerAccountId: offer.providerAccountId,
			completedAt: job.completedAt,
			billedMinutes: minutes,
			billedFreeMinutes: free,
			paidMicros: paid,
		}),
		account,
		Date.parse(at),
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

function isRepeatedCompletion(
	record: RelayCacheInflight,
	job: LabelJobObservation,
	nowMs: number,
): boolean {
	if (record.settledLabelJobs.includes(job.jobKey)) return true;
	return (
		record.settledLabelJobs.length >= MAX_SETTLED_LABEL_JOBS &&
		job.completedAt !== undefined &&
		nowMs - Date.parse(job.completedAt) >= REPEATED_DELIVERY_MS &&
		!record.labelHolds.some(({ jobKey }) => jobKey === job.jobKey)
	);
}

export function observeLabelJob(
	record: RelayCacheInflight,
	account: Account,
	job: LabelJobObservation,
	at: string,
): boolean {
	const offer =
		labelRoutedOffer(account, job.labels, job.runId) ??
		unlistedOffer(job.labels);
	const nowMs = Date.parse(at);
	if (!offer || isRepeatedCompletion(record, job, nowMs)) return false;
	if (job.status !== "completed" && record.closedLabelJobs.includes(job.jobKey))
		return false;
	record.labelHolds = record.labelHolds.filter(
		(hold) => !isLapsed(hold, nowMs),
	);
	const held = record.labelHolds.find(({ jobKey }) => jobKey === job.jobKey);
	if (job.startedAt && !held?.startedAt) {
		if (held) withdrawMiss(record, held, job.startedAt, nowMs);
		noteOutcome(record, offer, Date.parse(held?.queuedAt ?? job.startedAt), {
			atMs: Date.parse(job.startedAt),
			started: true,
		});
	}
	if (job.status === "completed") {
		if (held && !job.startedAt && !held.pickupMissed) {
			const queuedAtMs = Date.parse(held.queuedAt);
			const outcome = providerOutcomeOfJob(
				{ queuedAtMs },
				Date.parse(job.completedAt ?? at),
			);
			if (outcome) noteOutcome(record, offer, queuedAtMs, outcome);
		}
		record.labelHolds = record.labelHolds.filter((hold) => hold !== held);
		closeLabelJob(record, job.jobKey);
		settleLabelJob(record, account, offer, job, at);
		return true;
	}
	if (held) {
		if (!job.startedAt || held.startedAt) return false;
		held.startedAt = job.startedAt;
		return true;
	}
	const minutes = account.maxRuntimeMinutes + account.startupMinutes;
	const { free, paid } = hasCiPayer(offer)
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
		: { free: 0, paid: 0 };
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
		}),
	].slice(-MAX_LABEL_HOLDS);
	return true;
}
