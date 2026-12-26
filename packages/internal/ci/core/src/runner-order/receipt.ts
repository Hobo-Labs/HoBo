import type { Lease } from "../_generated/ci_pb.js";
import type { JobFact } from "../_generated/relay_job_pb.js";
import type { HostedListRate } from "../runner-routing/models.js";
import type { ActivityEntry } from "./activity.js";
import type { RunnerStepCatalog } from "./providers.js";
import { billedMinutes, type LedgerSpendReaderDeps } from "./spend.js";

export type ReceiptUnknown = Readonly<{ status: "unknown"; reason: string }>;

export type RunnerListPrice =
	| ReceiptUnknown
	| Readonly<{
			status: "vendor-list" | "modeled";
			provider: string;
			usdPerMinute: string;
			billing: HostedListRate["billing"];
	  }>;

export type ReceiptRun =
	| ReceiptUnknown
	| Readonly<{
			status: "finished";
			jobId: number;
			jobName: string;
			matchedBy: "lease" | "needs" | "label";
			conclusion: string;
			waitMs: number;
			runMs: number;
	  }>;

export type ReceiptReservation =
	| ReceiptUnknown
	| Readonly<{
			status: "recorded";
			leaseId: string;
			leaseState: string;
			provider: string;
			runsOn: string;
			minutes: number;
			freeMinutes: number;
			paidMicros: number;
	  }>;

export type ReceiptEstimate =
	| ReceiptUnknown
	| Readonly<{
			status: "vendor-list" | "modeled";
			provider: string;
			usdPerMinute: string;
			minutes: number;
			listMicros: number;
	  }>;

export type ReceiptUsage =
	| ReceiptUnknown
	| Readonly<{
			status: "estimated" | "provider-final";
			recordedMinutes: number | null;
			recordedFreeMinutes: number | null;
			paidMicros: number;
			settledAt: string;
			evidenceRef: string;
	  }>;

export type ReceiptReconciliation =
	| ReceiptUnknown
	| Readonly<{
			status: "within-reservation" | "over-reservation";
			overReservationMinutes: number | null;
			overReservationMicros: number;
			overEstimateMicros: number | null;
	  }>;

export type JobReceipt = Readonly<{
	decision: ActivityEntry;
	run: ReceiptRun;
	reservation: ReceiptReservation;
	estimate: ReceiptEstimate;
	observedUsage: ReceiptUsage;
	reconciliation: ReceiptReconciliation;
}>;

export type JobReceiptSources = Readonly<{
	attemptDecisions: readonly ActivityEntry[] | ReceiptUnknown;
	jobs: readonly JobFact[] | ReceiptUnknown;
	leases: readonly Lease[] | ReceiptUnknown;
	catalog: RunnerStepCatalog;
	rate: LedgerSpendReaderDeps["rate"];
}>;

const MICROS_PER_USD = 1_000_000;

function unknown(reason: string): ReceiptUnknown {
	return Object.freeze({ status: "unknown", reason });
}

function isUnknown<T>(
	source: readonly T[] | ReceiptUnknown,
): source is ReceiptUnknown {
	return "status" in source;
}

export function runnerListPrice(
	catalog: RunnerStepCatalog,
	step: string,
	runner: string,
	rateForLabel: LedgerSpendReaderDeps["rate"],
): RunnerListPrice {
	if (runner === "") return unknown("no runner label is recorded");
	const provider = [...catalog.hosted.keys()].find((key) => key === step);
	const rate =
		provider === undefined ? undefined : rateForLabel(provider, runner);
	if (provider === undefined || rate === undefined)
		return unknown(
			`${runner} (${step}) is unmetered here: the hosted per-minute price list has no entry for it, so its cost is unknown, not zero`,
		);
	return Object.freeze({
		status: rate.derived ? "modeled" : "vendor-list",
		provider,
		usdPerMinute: rate.usdPerMinute,
		billing: rate.billing,
	});
}

type RoutedJob = Readonly<{
	job: JobFact;
	matchedBy: "lease" | "needs" | "label";
}>;

function sameText(left: string, right: string): boolean {
	return left.trim().toLowerCase() === right.trim().toLowerCase();
}

function sharesRunner(entry: ActivityEntry, other: ActivityEntry): boolean {
	return (
		other.key !== entry.key &&
		other.leaseId === "" &&
		sameText(other.repository, entry.repository) &&
		other.runId === entry.runId &&
		other.runAttempt === entry.runAttempt &&
		sameText(other.runner, entry.runner)
	);
}

function queuedAfter(entry: ActivityEntry, job: JobFact): boolean {
	const decidedAtSecond =
		Math.floor((entry.decidedAtMs ?? entry.atMs) / 1000) * 1000;
	return job.queuedAtMs >= decidedAtSecond;
}

function routedJob(
	entry: ActivityEntry,
	sources: JobReceiptSources,
): RoutedJob | ReceiptUnknown {
	const { attemptDecisions, jobs } = sources;
	if (entry.runner === "") return unknown("no runner has taken the job");
	if (isUnknown(jobs)) return jobs;
	const labelled = jobs.filter(
		(job) =>
			!job.relay &&
			job.name !== entry.job &&
			job.labels.some((label) => sameText(label, entry.runner)),
	);
	const needing = labelled.filter((job) => job.needs.includes(entry.job));
	const matchedBy = needing.length > 0 ? "needs" : "label";
	const found =
		needing.length > 0
			? needing
			: labelled.filter(
					(job) => job.needs.length === 0 && queuedAfter(entry, job),
				);
	const [job] = found;
	if (job === undefined)
		return unknown(
			`the relay's run history holds no job on ${entry.runner} in this attempt queued after the decision`,
		);
	if (matchedBy === "label" && isUnknown(attemptDecisions))
		return attemptDecisions;
	if (
		found.length > 1 ||
		(matchedBy === "label" &&
			!isUnknown(attemptDecisions) &&
			attemptDecisions.some((other) => sharesRunner(entry, other)))
	)
		return unknown(
			`several jobs or decisions in this attempt share the label ${entry.runner}, so none can be told apart`,
		);
	return { job, matchedBy };
}

function runOf(routed: RoutedJob | ReceiptUnknown): ReceiptRun {
	if ("status" in routed) return routed;
	const { job, matchedBy } = routed;
	if (job.startedAtMs === undefined || job.completedAtMs === undefined)
		return unknown("the run history holds no start and finish time for it");
	return Object.freeze({
		status: "finished",
		jobId: job.id,
		jobName: job.name,
		matchedBy,
		conclusion: job.conclusion,
		waitMs: Math.max(0, job.startedAtMs - job.queuedAtMs),
		runMs: Math.max(0, job.completedAtMs - job.startedAtMs),
	});
}

function leaseOf(
	entry: ActivityEntry,
	routed: RoutedJob | ReceiptUnknown,
	leases: JobReceiptSources["leases"],
): Lease | ReceiptUnknown {
	if ("status" in routed) return routed;
	if (isUnknown(leases)) return leases;
	const { id } = routed.job;
	const live = leases.filter(
		(lease) =>
			lease.state !== "cancelled" &&
			sameText(lease.repository, entry.repository),
	);
	const ran = live.filter((lease) => lease.actualJobId === id);
	const held =
		ran.length > 0
			? ran
			: live.filter((lease) => lease.actualJobId === 0 && lease.jobId === id);
	const [lease] = held;
	if (lease === undefined)
		return unknown(
			"the leases the relay returned hold no reservation for this job",
		);
	return held.length === 1
		? lease
		: unknown(
				"the leases the relay returned hold several reservations for this job",
			);
}

const NOT_SEEN_RUNNING =
	"the reservation was made for this job, but no runner of that lease was seen running it";

function namedLease(
	entry: ActivityEntry,
	leases: JobReceiptSources["leases"],
): Lease | ReceiptUnknown {
	if (isUnknown(leases)) return leases;
	return (
		leases.find((lease) => lease.id === entry.leaseId) ??
		unknown("the relay no longer holds the lease of this decision")
	);
}

function leasedJob(
	lease: Lease | ReceiptUnknown,
	jobs: JobReceiptSources["jobs"],
): RoutedJob | ReceiptUnknown {
	if (isUnknown(jobs)) return jobs;
	if ("status" in lease) return lease;
	if (lease.actualJobId !== lease.jobId) return unknown(NOT_SEEN_RUNNING);
	const job = jobs.find(({ id }) => id === lease.jobId);
	return job
		? { job, matchedBy: "lease" }
		: unknown(
				"the relay's run history does not hold the job of this lease yet",
			);
}

type Joined = Readonly<{
	routed: RoutedJob | ReceiptUnknown;
	lease: Lease | ReceiptUnknown;
}>;

function join(entry: ActivityEntry, sources: JobReceiptSources): Joined {
	if (entry.leaseId === "") {
		const routed = routedJob(entry, sources);
		return { routed, lease: leaseOf(entry, routed, sources.leases) };
	}
	const lease = namedLease(entry, sources.leases);
	return { routed: leasedJob(lease, sources.jobs), lease };
}

function reservationOf(lease: Lease | ReceiptUnknown): ReceiptReservation {
	if ("status" in lease) return lease;
	return Object.freeze({
		status: "recorded",
		leaseId: lease.id,
		leaseState: lease.state,
		provider: lease.provider,
		runsOn: lease.runsOn,
		minutes: lease.reservedMinutes,
		freeMinutes: lease.reservedFreeMinutes,
		paidMicros: lease.reservedPaidMicros,
	});
}

function usageOf(lease: Lease | ReceiptUnknown): ReceiptUsage {
	if ("status" in lease) return lease;
	const status = (["estimated", "provider-final"] as const).find(
		(provenance) => provenance === lease.usageProvenance,
	);
	if (status === undefined || lease.settledAt === "")
		return unknown("no usage is recorded against the reservation yet");
	const measured = lease.usageCompletedAt !== "";
	return Object.freeze({
		status,
		recordedMinutes: measured ? lease.billedMinutes : null,
		recordedFreeMinutes: measured ? lease.billedFreeMinutes : null,
		paidMicros: lease.paidMicros,
		settledAt: lease.settledAt,
		evidenceRef: lease.usageEvidenceRef,
	});
}

function estimateOf(run: ReceiptRun, price: RunnerListPrice): ReceiptEstimate {
	if (run.status === "unknown") return run;
	if (price.status === "unknown") return price;
	const minutes = billedMinutes(run.runMs, price.billing);
	return Object.freeze({
		status: price.status,
		provider: price.provider,
		usdPerMinute: price.usdPerMinute,
		minutes,
		listMicros: Math.round(
			minutes * Number(price.usdPerMinute) * MICROS_PER_USD,
		),
	});
}

function reconcile(
	reservation: ReceiptReservation,
	estimate: ReceiptEstimate,
	usage: ReceiptUsage,
): ReceiptReconciliation {
	if (usage.status === "unknown") return usage;
	if (usage.status === "estimated")
		return unknown(
			"the recorded usage is HoBo's own estimate; the provider has not confirmed a final amount",
		);
	if (reservation.status === "unknown") return reservation;
	const overReservationMinutes =
		usage.recordedMinutes === null
			? null
			: usage.recordedMinutes - reservation.minutes;
	const overReservationMicros = usage.paidMicros - reservation.paidMicros;
	return Object.freeze({
		status:
			(overReservationMinutes ?? 0) > 0 || overReservationMicros > 0
				? "over-reservation"
				: "within-reservation",
		overReservationMinutes,
		overReservationMicros,
		overEstimateMicros:
			estimate.status === "unknown"
				? null
				: usage.paidMicros - estimate.listMicros,
	});
}

export function jobReceipt(
	entry: ActivityEntry,
	sources: JobReceiptSources,
): JobReceipt {
	const { routed, lease } = join(entry, sources);
	const run = runOf(routed);
	const reservation = reservationOf(lease);
	const ranOnLease =
		!("status" in lease) &&
		lease.actualJobId !== 0 &&
		(entry.leaseId === "" || lease.actualJobId === lease.jobId);
	const host =
		reservation.status === "recorded" && ranOnLease
			? { step: reservation.provider, runner: reservation.runsOn }
			: { step: entry.step, runner: entry.runner };
	const estimate = estimateOf(
		run,
		runnerListPrice(sources.catalog, host.step, host.runner, sources.rate),
	);
	const observedUsage =
		"status" in lease || ranOnLease
			? usageOf(lease)
			: unknown(NOT_SEEN_RUNNING);
	return Object.freeze({
		decision: entry,
		run,
		reservation,
		estimate,
		observedUsage,
		reconciliation: reconcile(reservation, estimate, observedUsage),
	});
}
