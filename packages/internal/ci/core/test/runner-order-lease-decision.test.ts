import { DatabaseSync } from "node:sqlite";
import { clone, create } from "@bufbuild/protobuf";
import { afterEach, describe, expect, it } from "vitest";
import {
	AccountSchema,
	ConfigurationSchema,
	ConnectionSchema,
	type Job,
	JobSchema,
	type Lease,
	LeaseSchema,
	type Offer,
	OfferSchema,
} from "../src/_generated/ci_pb.js";
import {
	JobFactSchema,
	RunnerRouteEventSchema,
} from "../src/_generated/relay_job_pb.js";
import {
	type ActivityEntry,
	activityFeed,
	journalActivity,
} from "../src/runner-order/activity.js";
import { SqliteRouteJournal } from "../src/runner-order/journal-sqlite.js";
import {
	leaseRouteEvent,
	type ReservedLease,
} from "../src/runner-order/lease-decision.js";
import {
	type JobReceiptSources,
	jobReceipt,
} from "../src/runner-order/receipt.js";
import { defineRunnerRouteEvent } from "../src/runner-order/relay-job.js";
import { SqliteCiStore } from "../src/sqlite-store.js";
import { hostedRunnerProviders } from "./fixtures/hosted-runner-providers.js";
import {
	fixtureRunnerCatalog,
	testRouteRequest,
} from "./fixtures/runner-order-catalog.js";

const NOW = "2026-10-26T12:00:00Z";
const NOW_MS = Date.parse(NOW);
const RUNNER = "blacksmith-2vcpu-ubuntu-2404";
const stores: SqliteCiStore[] = [];
afterEach(() => {
	for (const store of stores.splice(0)) store.close();
});

function offer(
	id: string,
	init: Partial<Omit<Offer, "$typeName" | "$unknown">> = {},
): Offer {
	return create(OfferSchema, {
		id,
		provider: "blacksmith",
		providerAccountId: `owned-${id}`,
		backend: "gh-actions",
		enabled: true,
		runsOn: RUNNER,
		priceMicrosPerMinute: 4000,
		budgetMicros: 1_000_000,
		concurrency: 2,
		observedAt: "2026-10-26T00:00:00Z",
		validUntil: "2026-10-27T00:00:00Z",
		sourceUrl: "https://example.test/usage",
		bridgeAcknowledged: true,
		...init,
	});
}

function job(id: number): Job {
	return create(JobSchema, {
		id,
		runId: 9001,
		runAttempt: 1,
		repositoryId: 101,
		installationId: 10,
		repository: "octo/app",
		name: "test (ubuntu-24.04, 22)",
		labels: ["hobo"],
		action: "queued",
	});
}

async function reserving(
	offers: readonly Offer[],
	onLeaseReserved: (reserved: ReservedLease) => void,
	budgetMicros = 1_000_000,
) {
	const store = new SqliteCiStore(":memory:", {
		providers: hostedRunnerProviders,
		now: () => NOW_MS,
		onLeaseReserved,
	});
	stores.push(store);
	await store.configure(
		create(ConfigurationSchema, {
			accounts: [
				create(AccountSchema, {
					id: "acct-1",
					budgetMicros,
					maxRuntimeMinutes: 9,
					startupMinutes: 1,
					offers: [...offers],
				}),
			],
			connections: [
				create(ConnectionSchema, {
					accountId: "acct-1",
					repository: "octo/app",
					repositoryId: 101,
					installationId: 10,
					bridgeWorkflow: "host.yml",
					bridgeSha: "a".repeat(40),
					runnerGroupId: 1,
					allowedEvents: ["push"],
					allowedRefs: ["refs/heads/main"],
					trustedRepositoryAcknowledged: true,
					bridgeRef: "hobo-ci-v1",
					dispatcherActorId: 123,
				}),
			],
		}),
		0,
		NOW,
	);
	const account = (await store.configuration())?.configuration?.accounts[0];
	if (!account) throw new Error("account missing");
	return {
		reserve: (id: number) => store.reserve(account, job(id), NOW),
		stored: () => store.all(),
	};
}

function entryOf(reserved: ReservedLease): ActivityEntry {
	const [entry] = activityFeed([leaseRouteEvent(reserved, "relay-1")]).entries;
	if (!entry) throw new Error("the lease gave no entry");
	return entry;
}

describe("the decision a new lease records", () => {
	it("names the chosen runner and why each other offer was passed over", async () => {
		const seen: ReservedLease[] = [];
		const { reserve } = await reserving(
			[
				offer("free", { freeMinutes: 10 }),
				offer("dear", { priceMicrosPerMinute: 8000 }),
				offer("capped", { budgetMicros: 1 }),
				offer("off", { enabled: false }),
				offer("late", { validUntil: "2026-10-26T12:01:00Z" }),
			],
			(reserved) => seen.push(reserved),
		);
		const lease = await reserve(71);
		expect(seen).toHaveLength(1);
		expect(seen[0]?.lease.id).toBe(lease?.id);
		const [reserved] = seen;
		if (!reserved) throw new Error("no lease was announced");
		const entry = entryOf(reserved);
		expect(entry).toMatchObject({
			mode: "lease",
			leaseId: lease?.id,
			jobId: lease?.id,
			repository: "octo/app",
			runId: 9001,
			runAttempt: 1,
			job: "test (ubuntu-24.04, 22)",
			atMs: NOW_MS,
			outcome: "routed",
			runner: RUNNER,
			step: "blacksmith",
			why: `Routed to ${RUNNER} (blacksmith). The relay chose it by price and budget among the account's offers; it did not walk the committed runner order.`,
		});
		expect([...entry.passedOver].sort()).toEqual([
			"blacksmith: another runner ranked ahead of it (offer dear: $0.080000 and 0 included minutes, against $0.000000 and 10 included minutes)",
			"blacksmith: it cannot take this job now (offer late: its price is not confirmed for the whole job)",
			"blacksmith: it cannot take this job now (offer off: it is turned off)",
			"blacksmith: it would exceed a budget (offer capped: $0.040000 more than its budget of $0.000001 allows, with $0.000000 spent or held)",
		]);
	});

	it("says when an offer is running as many jobs as it may", async () => {
		const seen: ReservedLease[] = [];
		const { reserve } = await reserving(
			[offer("free", { freeMinutes: 100, concurrency: 1 }), offer("paid")],
			(reserved) => seen.push(reserved),
		);
		await reserve(71);
		await reserve(72);
		expect(seen.map(({ lease }) => lease.offerId)).toEqual(["free", "paid"]);
		expect(seen[1]?.passedOver).toMatchObject([
			{ reason: "offer_full", detail: "offer free: 1 of 1 in use" },
		]);
	});

	it("announces a lease once, and nothing when no offer fits", async () => {
		const seen: ReservedLease[] = [];
		const { reserve } = await reserving([offer("paid")], (reserved) =>
			seen.push(reserved),
		);
		const first = await reserve(71);
		expect((await reserve(71))?.id).toBe(first?.id);
		expect(seen).toHaveLength(1);

		const none: ReservedLease[] = [];
		const broke = await reserving(
			[offer("paid")],
			(reserved) => none.push(reserved),
			1,
		);
		expect(await broke.reserve(71)).toBeUndefined();
		expect(none).toEqual([]);
	});

	it("keeps the lease when the observer throws", async () => {
		const { reserve, stored } = await reserving([offer("paid")], () => {
			throw new Error("journal unavailable");
		});
		const lease = await reserve(71);
		expect(lease?.state).toBe("reserved");
		expect((await stored()).map(({ id }) => id)).toEqual([lease?.id]);
	});

	it("reads back the same from the SQLite journal", async () => {
		const seen: ReservedLease[] = [];
		const { reserve } = await reserving([offer("paid")], (reserved) =>
			seen.push(reserved),
		);
		await reserve(71);
		const [reserved] = seen;
		if (!reserved) throw new Error("no lease was announced");
		const journal = new SqliteRouteJournal(new DatabaseSync(":memory:"), {
			nowMs: () => NOW_MS,
		});
		await journal.record(leaseRouteEvent(reserved, "relay-1"));
		await journal.record(leaseRouteEvent(reserved, "relay-1"));
		expect((await journalActivity(journal, "acct-1")).entries).toEqual([
			entryOf(reserved),
		]);
	});

	it("refuses an event that mixes a lease with another kind of decision", () => {
		const event = leaseRouteEvent({ lease: LEASE, passedOver: [] }, "relay-1");
		for (const change of [
			{ mode: "relay" },
			{ jobId: "" },
			{ type: "runner.route.Requested", decision: undefined },
		])
			expect(() =>
				defineRunnerRouteEvent(
					Object.assign(clone(RunnerRouteEventSchema, event), change),
				),
			).toThrow();
	});
});

const LEASE: Lease = create(LeaseSchema, {
	id: "lease-1",
	accountId: "acct-1",
	provider: "blacksmith",
	repository: "octo/app",
	originalRunId: 9001,
	runAttempt: 1,
	jobId: 71,
	actualJobId: 71,
	jobName: "test (ubuntu-24.04, 22)",
	runsOn: RUNNER,
	state: "completed",
	reservedMinutes: 10,
	reservedPaidMicros: 40_000,
	createdAt: NOW,
	settledAt: NOW,
	usageCompletedAt: NOW,
	usageProvenance: "estimated",
	billedMinutes: 2,
	paidMicros: 8_000,
});
const FACT = create(JobFactSchema, {
	id: 71,
	name: "test",
	labels: [RUNNER],
	conclusion: "success",
	queuedAtMs: NOW_MS,
	startedAtMs: NOW_MS + 1_000,
	completedAtMs: NOW_MS + 61_000,
});

function sources(init: Partial<JobReceiptSources> = {}): JobReceiptSources {
	return {
		attemptDecisions: [],
		jobs: [FACT],
		leases: [LEASE],
		catalog: fixtureRunnerCatalog,
		rate: () => undefined,
		...init,
	};
}

describe("the receipt of a lease decision", () => {
	const decision = entryOf({ lease: LEASE, passedOver: [] });

	it("joins the run, reservation and usage by the lease", () => {
		expect(jobReceipt(decision, sources())).toMatchObject({
			run: { status: "finished", jobId: 71, matchedBy: "lease" },
			reservation: { status: "recorded", leaseId: "lease-1", minutes: 10 },
			observedUsage: { status: "estimated", recordedMinutes: 2 },
			reconciliation: { status: "unknown" },
		});
	});

	it("still joins the reservation where the relay keeps no run history", () => {
		const jobs = {
			status: "unknown",
			reason: "this relay keeps no run history",
		} as const;
		const receipt = jobReceipt(decision, sources({ jobs }));
		expect(receipt.run).toEqual(jobs);
		expect(receipt.estimate).toEqual(jobs);
		expect(receipt.reservation).toMatchObject({ leaseId: "lease-1" });
		expect(receipt.observedUsage).toMatchObject({ status: "estimated" });
	});

	it("never takes another lease for the one it names", () => {
		const other = clone(LeaseSchema, LEASE);
		other.id = "lease-2";
		const receipt = jobReceipt(decision, sources({ leases: [other] }));
		expect(receipt.reservation).toEqual({
			status: "unknown",
			reason: "the relay no longer holds the lease of this decision",
		});
		expect(receipt.observedUsage.status).toBe("unknown");
	});

	it("does not charge this job for another job its runner took", () => {
		const taken = clone(LeaseSchema, LEASE);
		taken.actualJobId = 72;
		const receipt = jobReceipt(decision, sources({ leases: [taken] }));
		expect(receipt.reservation.status).toBe("recorded");
		expect(receipt.observedUsage).toEqual({
			status: "unknown",
			reason:
				"the reservation was made for this job, but no runner of that lease was seen running it",
		});
	});

	it("does not make the relay job's own decision ambiguous", () => {
		const [routed] = activityFeed([
			create(RunnerRouteEventSchema, {
				type: "runner.route.Decided",
				accountId: "acct-1",
				atMs: NOW_MS,
				request: { ...testRouteRequest("octo/app", 9001), job: "route" },
				decision: { outcome: "routed", runner: RUNNER, step: "blacksmith" },
				mode: "relay",
				jobId: "relay-job",
			}),
		]).entries;
		if (!routed) throw new Error("the relay decision gave no entry");
		expect(
			jobReceipt(routed, sources({ attemptDecisions: [routed, decision] })).run,
		).toMatchObject({ status: "finished", jobId: 71, matchedBy: "label" });
	});
});
