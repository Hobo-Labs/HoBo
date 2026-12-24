import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import { clone, create } from "@bufbuild/protobuf";
import {
	BudgetAdmissionDeniedError,
	BudgetReservationSchema,
} from "@hobo/economics-broker";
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
	type LeaseObserver,
	leaseRouteEvent,
	type ReservedLease,
} from "../src/runner-order/lease-decision.js";
import {
	type JobReceiptSources,
	jobReceipt,
} from "../src/runner-order/receipt.js";
import { defineRunnerRouteEvent } from "../src/runner-order/relay-job.js";
import type { CiSharedBudgetHooks } from "../src/shared-budget.js";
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
const directories: string[] = [];
afterEach(() => {
	for (const store of stores.splice(0)) store.close();
	for (const directory of directories.splice(0))
		rmSync(directory, { recursive: true, force: true });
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
	onLeaseReserved: LeaseObserver,
	budgetMicros = 1_000_000,
	{
		database = ":memory:",
		sharedBudget,
	}: { database?: string; sharedBudget?: CiSharedBudgetHooks } = {},
) {
	const options: ConstructorParameters<typeof SqliteCiStore>[1] = {
		providers: hostedRunnerProviders,
		now: () => NOW_MS,
		onLeaseReserved,
	};
	if (sharedBudget) options.sharedBudget = sharedBudget;
	const store = new SqliteCiStore(database, options);
	stores.push(store);
	const configured = create(AccountSchema, {
		id: "acct-1",
		budgetMicros,
		maxRuntimeMinutes: 9,
		startupMinutes: 1,
		offers: [...offers],
	});
	if (sharedBudget)
		configured.budgetPolicy = {
			schemaVersion: "hobo.budget-policy/v1",
			tenantId: "tenant",
			budgetId: "budget",
			periodId: "p1",
			revision: "r1",
			workloads: ["ci"],
			currency: "USD",
			limitMicros: budgetMicros,
			objective: "min-cost",
			enforcement: "conservative",
			periodKind: "manual",
		};
	await store.configure(
		create(ConfigurationSchema, {
			accounts: [configured],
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
		reserve: (id: number, init: Partial<Pick<Job, "isolatedRequired">> = {}) =>
			store.reserve(account, Object.assign(job(id), init), NOW),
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
			(reserved) => void seen.push(reserved),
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
			why: `Routed to ${RUNNER} (blacksmith). The relay decided by price and budget among the account's offers; it did not walk the committed runner order.`,
		});
		expect([...entry.passedOver].sort()).toEqual([
			"blacksmith: another runner ranked ahead of it (offer dear: $0.080000 and 0 included minutes, against $0.000000 and 10 included minutes)",
			"blacksmith: it cannot take this job now (offer late: its price is not confirmed for the whole job)",
			"blacksmith: it cannot take this job now (offer off: it is turned off)",
			"blacksmith: it would exceed a budget (offer capped: it costs $0.040000, and $0.000000 of its budget of $0.000001 is spent or held)",
		]);
	});

	it("says when an offer is running as many jobs as it may", async () => {
		const seen: ReservedLease[] = [];
		const { reserve } = await reserving(
			[offer("free", { freeMinutes: 100, concurrency: 1 }), offer("paid")],
			(reserved) => void seen.push(reserved),
		);
		await reserve(71);
		await reserve(72);
		expect(seen.map(({ lease }) => lease.offerId)).toEqual(["free", "paid"]);
		expect(seen[1]?.passedOver).toMatchObject([
			{ reason: "offer_full", detail: "offer free: 1 of 1 in use" },
		]);
	});

	it("says when an offer's commercial terms do not cover the job", async () => {
		const seen: ReservedLease[] = [];
		const { reserve } = await reserving(
			[
				offer("later", {
					commercialTerms: {
						rates: [
							{
								effectiveFrom: "2026-10-26T12:00:01Z",
								priceMicrosPerMinute: 1000,
							},
						],
					},
				}),
				offer("paid"),
			],
			(reserved) => {
				seen.push(reserved);
			},
		);
		await reserve(71);
		expect(
			seen.map(({ lease, passedOver }) => [
				lease.offerId,
				passedOver.map((skip) => [skip.reason, skip.detail]),
			]),
		).toEqual([
			[
				"paid",
				[
					[
						"offer_unusable",
						"offer later: its commercial terms do not cover this job",
					],
				],
			],
		]);
	});

	it("announces a lease once, and nothing when no offer fits", async () => {
		const seen: ReservedLease[] = [];
		const { reserve } = await reserving(
			[offer("paid")],
			(reserved) => void seen.push(reserved),
		);
		const first = await reserve(71);
		expect((await reserve(71))?.id).toBe(first?.id);
		expect(seen).toHaveLength(1);

		const none: ReservedLease[] = [];
		const broke = await reserving(
			[offer("paid")],
			(reserved) => void none.push(reserved),
			1,
		);
		expect(await broke.reserve(71)).toBeUndefined();
		expect(none).toEqual([]);
	});

	it("says which offers cannot isolate a job, and which have no workflow for it", async () => {
		const seen: ReservedLease[] = [];
		const { reserve } = await reserving(
			[
				offer("hosted"),
				offer("box", {
					provider: "hobo-box-worker",
					backend: "isolated-container",
					runsOn: "hobo-isolated-worker",
					priceMicrosPerMinute: 0,
					budgetMicros: 0,
				}),
			],
			(reserved) => {
				seen.push(reserved);
			},
		);
		await reserve(71);
		await reserve(72, { isolatedRequired: true });
		expect(
			seen.map(({ lease, passedOver }) => [
				lease.offerId,
				passedOver.map(({ reason, detail }) => [reason, detail]),
			]),
		).toEqual([
			[
				"hosted",
				[["offer_unusable", "offer box: it has no workflow to run this job"]],
			],
			["box", [["offer_unusable", "offer hosted: it cannot isolate this job"]]],
		]);
	});

	it("says when the shared budget refused a cheaper offer", async () => {
		const seen: ReservedLease[] = [];
		const allowed = () => create(BudgetReservationSchema);
		const { reserve } = await reserving(
			[offer("cheap", { freeMinutes: 100 }), offer("next")],
			(reserved) => {
				seen.push(reserved);
			},
			1_000_000,
			{
				sharedBudget: {
					reserve(lease) {
						if (lease.offerId === "cheap")
							throw new BudgetAdmissionDeniedError(
								"budget.exhausted",
								"no budget left",
							);
						return allowed();
					},
					claim: allowed,
					uncertain: allowed,
					settle: allowed,
					releaseUnused: allowed,
				},
			},
		);
		expect((await reserve(71))?.offerId).toBe("next");
		expect(seen).toHaveLength(1);
		expect(seen[0]?.passedOver).toMatchObject([
			{
				reason: "budget_limit",
				detail: "offer cheap: the shared budget refused it",
			},
		]);
	});

	it("announces a lease only once another reader can see it", async () => {
		const directory = mkdtempSync(join(tmpdir(), "hobo-lease-decision-"));
		directories.push(directory);
		const database = join(directory, "ci.sqlite");
		const visible: number[] = [];
		const { reserve } = await reserving(
			[offer("paid")],
			() => {
				const reader = new DatabaseSync(database, { readOnly: true });
				visible.push(reader.prepare("SELECT * FROM leases").all().length);
				reader.close();
			},
			1_000_000,
			{ database },
		);
		await reserve(71);
		expect(visible).toEqual([1]);
	});

	it("keeps the lease when the observer's promise is rejected", async () => {
		let unhandled = 0;
		const note = () => {
			unhandled += 1;
		};
		process.on("unhandledRejection", note);
		try {
			const { reserve } = await reserving([offer("paid")], async () => {
				throw new Error("journal unavailable");
			});
			expect((await reserve(71))?.state).toBe("reserved");
			await setImmediate();
			expect(unhandled).toBe(0);
		} finally {
			process.off("unhandledRejection", note);
		}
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
		const { reserve } = await reserving(
			[offer("paid")],
			(reserved) => void seen.push(reserved),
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

	it("does not claim a provider was picked when none fits", () => {
		const [entry] = activityFeed([
			create(RunnerRouteEventSchema, {
				type: "runner.route.Decided",
				accountId: "acct-1",
				atMs: NOW_MS,
				request: { repository: "octo/app", runId: 9001n, runAttempt: 1 },
				decision: { outcome: "none", reason: "no provider fits" },
				mode: "provider",
				node: "relay-1",
				jobId: "provider-1",
			}),
		]).entries;
		expect(entry?.why).toBe(
			"no provider fits. The relay decided by the account's provider priority; it did not walk the committed runner order.",
		);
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

	it.each([
		["another job its runner took", { actualJobId: 72 }],
		["a run it lost to another lease", { actualJobId: 0, state: "cancelled" }],
	])("claims no run, estimate or usage for %s", (_name, change) => {
		const lease = Object.assign(clone(LeaseSchema, LEASE), change);
		const receipt = jobReceipt(decision, sources({ leases: [lease] }));
		const notSeen = {
			status: "unknown",
			reason:
				"the reservation was made for this job, but no runner of that lease was seen running it",
		};
		expect(receipt.reservation).toMatchObject({
			status: "recorded",
			leaseState: lease.state,
		});
		expect(receipt.run).toEqual(notSeen);
		expect(receipt.estimate).toEqual(notSeen);
		expect(receipt.observedUsage).toEqual(notSeen);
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
