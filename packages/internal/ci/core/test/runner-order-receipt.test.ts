import { create } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import { type Lease, LeaseSchema } from "../src/_generated/ci_pb.js";
import {
	type JobFact,
	JobFactSchema,
	RunnerRouteEventSchema,
} from "../src/_generated/relay_job_pb.js";
import {
	type ActivityEntry,
	activityFeed,
} from "../src/runner-order/activity.js";
import {
	type JobReceiptSources,
	jobReceipt,
} from "../src/runner-order/receipt.js";
import {
	fixtureRunnerCatalog,
	testRouteRequest,
} from "./fixtures/runner-order-catalog.js";

const START = 1_763_337_600_000;
const MINUTE = 60_000;
const DEPOT = "depot-ubuntu-24.04";

function entry(
	init: Readonly<{
		outcome?: string;
		step?: string;
		runner?: string;
		job?: string;
		jobId?: string;
	}> = {},
): ActivityEntry {
	const outcome = init.outcome ?? "routed";
	const [found] = activityFeed([
		create(RunnerRouteEventSchema, {
			type: "runner.route.Decided",
			accountId: "acct-1",
			atMs: START,
			request: {
				...testRouteRequest("octo/app", 9001),
				job: init.job ?? "route",
			},
			decision: {
				outcome,
				runner: outcome === "none" ? "" : (init.runner ?? DEPOT),
				step: outcome === "none" ? "" : (init.step ?? "depot"),
				skipped: [{ key: "machine", reason: "machine_full" }],
			},
			jobId: init.jobId ?? "j1",
		}),
	]).entries;
	if (!found) throw new Error("the fixture decision gave no entry");
	return found;
}

function job(
	init: Partial<Omit<JobFact, "$typeName" | "$unknown">> = {},
): JobFact {
	return create(JobFactSchema, {
		id: 71,
		name: "Build and test",
		labels: [DEPOT],
		conclusion: "success",
		queuedAtMs: START,
		startedAtMs: START + 30_000,
		completedAtMs: START + 30_000 + 10 * MINUTE,
		...init,
	});
}

const ROUTE_JOB = job({
	id: 70,
	name: "route",
	labels: ["ubuntu-24.04"],
	relay: true,
	completedAtMs: START + 31_000,
});

function lease(
	init: Partial<Omit<Lease, "$typeName" | "$unknown">> = {},
): Lease {
	return create(LeaseSchema, {
		id: "lease-1",
		accountId: "acct-1",
		provider: "depot",
		repository: "octo/app",
		originalRunId: 9001,
		runAttempt: 1,
		jobId: 71,
		actualJobId: 71,
		jobName: "Build and test",
		runsOn: DEPOT,
		state: "running",
		reservedMinutes: 15,
		reservedPaidMicros: 90_000,
		...init,
	});
}

const SETTLED = {
	state: "completed",
	settledAt: "2025-11-17T00:20:00.000Z",
	usageCompletedAt: "2025-11-17T00:19:00.000Z",
	billedMinutes: 10,
	paidMicros: 60_000,
} as const;
const FINAL = {
	...SETTLED,
	usageProvenance: "provider-final",
	usageEvidenceRef: "invoice:line-7",
} as const;

function sources(init: Partial<JobReceiptSources> = {}): JobReceiptSources {
	return {
		attemptDecisions: [],
		jobs: [ROUTE_JOB, job()],
		leases: [lease()],
		catalog: fixtureRunnerCatalog,
		rate: () => ({
			vcpus: 2,
			label: DEPOT,
			usdPerMinute: "0.006",
			billing: "per-second",
			derived: false,
		}),
		...init,
	};
}

describe("jobReceipt", () => {
	it("keeps the decision, reservation, list-price estimate and provider-final usage apart", () => {
		const decision = entry();
		expect(jobReceipt(decision, sources({ leases: [lease(FINAL)] }))).toEqual({
			decision,
			run: {
				status: "finished",
				jobId: 71,
				jobName: "Build and test",
				matchedBy: "label",
				conclusion: "success",
				waitMs: 30_000,
				runMs: 10 * MINUTE,
			},
			reservation: {
				status: "recorded",
				leaseId: "lease-1",
				leaseState: "completed",
				provider: "depot",
				runsOn: DEPOT,
				minutes: 15,
				freeMinutes: 0,
				paidMicros: 90_000,
			},
			estimate: {
				status: "vendor-list",
				provider: "depot",
				usdPerMinute: "0.006",
				minutes: 10,
				listMicros: 60_000,
			},
			observedUsage: {
				status: "provider-final",
				recordedMinutes: 10,
				recordedFreeMinutes: 0,
				paidMicros: 60_000,
				settledAt: SETTLED.settledAt,
				evidenceRef: "invoice:line-7",
			},
			reconciliation: {
				status: "within-reservation",
				overReservationMinutes: -5,
				overReservationMicros: -30_000,
				overEstimateMicros: 0,
			},
		});
	});

	it("never turns a reservation or HoBo's own settlement into a bill", () => {
		const held = jobReceipt(entry(), sources());
		expect(held.reservation).toMatchObject({ paidMicros: 90_000 });
		expect(held.observedUsage.status).toBe("unknown");
		expect(held.reconciliation.status).toBe("unknown");
		const settled = jobReceipt(
			entry(),
			sources({
				leases: [lease({ ...SETTLED, usageProvenance: "estimated" })],
			}),
		);
		expect(settled.observedUsage).toMatchObject({
			status: "estimated",
			paidMicros: 60_000,
		});
		expect(settled.reconciliation).toEqual({
			status: "unknown",
			reason: expect.stringContaining("has not confirmed a final amount"),
		});
	});

	it("reports a late overrun once the provider's final usage passes the estimate", () => {
		const before = jobReceipt(
			entry(),
			sources({
				leases: [lease({ ...SETTLED, usageProvenance: "estimated" })],
			}),
		);
		const after = jobReceipt(
			entry(),
			sources({
				leases: [
					lease({
						...FINAL,
						settledAt: "2025-11-19T08:00:00.000Z",
						billedMinutes: 25,
						paidMicros: 150_000,
					}),
				],
			}),
		);
		expect(before.reconciliation.status).toBe("unknown");
		expect(after.reconciliation).toEqual({
			status: "over-reservation",
			overReservationMinutes: 10,
			overReservationMicros: 60_000,
			overEstimateMicros: 90_000,
		});
		expect(after.estimate).toEqual(before.estimate);
	});

	it.each([
		[
			"usage over the estimate that the reservation covered",
			{ billedMinutes: 11, paidMicros: 66_000 },
			{
				status: "within-reservation",
				overReservationMinutes: -4,
				overReservationMicros: -24_000,
				overEstimateMicros: 6_000,
			},
		],
		[
			"minutes over the reservation that included minutes paid for",
			{
				reservedFreeMinutes: 15,
				reservedPaidMicros: 0,
				billedMinutes: 40,
				billedFreeMinutes: 40,
				paidMicros: 0,
			},
			{
				status: "over-reservation",
				overReservationMinutes: 25,
				overReservationMicros: 0,
				overEstimateMicros: -60_000,
			},
		],
		[
			"a final charge on a lease whose minutes were never recorded",
			{ usageCompletedAt: "", billedMinutes: 0 },
			{
				status: "within-reservation",
				overReservationMinutes: null,
				overReservationMicros: -30_000,
				overEstimateMicros: 0,
			},
		],
	])("reconciles %s", (_name, change, reconciliation) => {
		expect(
			jobReceipt(entry(), sources({ leases: [lease({ ...FINAL, ...change })] }))
				.reconciliation,
		).toEqual(reconciliation);
	});

	it("marks a price no vendor prints as modeled", () => {
		const rate = sources().rate("depot", DEPOT);
		if (!rate) throw new Error("the fixture has a rate");
		expect(
			jobReceipt(entry(), sources({ rate: () => ({ ...rate, derived: true }) }))
				.estimate.status,
		).toBe("modeled");
	});

	it.each([
		["a hosted label with no list price", "depot", DEPOT, () => undefined],
		["a step no provider meters", "github", "ubuntu-24.04", sources().rate],
	])("stays unknown for %s", (_name, step, runner, rate) => {
		expect(
			jobReceipt(
				entry({ step, runner }),
				sources({ jobs: [job({ labels: [runner] })], leases: [], rate }),
			).estimate,
		).toEqual({
			status: "unknown",
			reason: `${runner} (${step}) is unmetered here: the hosted per-minute price list has no entry for it, so its cost is unknown, not zero`,
		});
	});

	it("prices a fleet job at the provider its lease ran on", () => {
		const asked: string[] = [];
		const base = sources();
		const receipt = jobReceipt(
			entry({ step: "fleet", runner: "hobo" }),
			sources({
				jobs: [job({ labels: ["hobo"] })],
				rate: (provider, label) => {
					asked.push(`${provider} ${label}`);
					return base.rate(provider, label);
				},
			}),
		);
		expect(asked).toEqual([`depot ${DEPOT}`]);
		expect(receipt.estimate).toMatchObject({
			status: "vendor-list",
			provider: "depot",
		});
	});

	it("describes the routed job, never the job that asked for the route", () => {
		expect(
			jobReceipt(
				entry({ step: "github", runner: "ubuntu-24.04" }),
				sources({ jobs: [ROUTE_JOB] }),
			).run,
		).toMatchObject({
			status: "unknown",
			reason: expect.stringContaining("no job on ubuntu-24.04"),
		});
	});

	it("leaves out a job that was queued before the decision", () => {
		const asking = job({
			id: 69,
			name: "Pick a runner",
			queuedAtMs: START - 5_000,
		});
		expect(
			jobReceipt(entry(), sources({ jobs: [asking, job()] })).run,
		).toMatchObject({ status: "finished", jobId: 71 });
		expect(jobReceipt(entry(), sources({ jobs: [asking] })).run).toMatchObject({
			status: "unknown",
			reason: expect.stringContaining("queued after the decision"),
		});
	});

	it("needs every decision of the attempt before it trusts a label alone", () => {
		const attemptDecisions = {
			status: "unknown",
			reason: "the journal was cut short",
		} as const;
		expect(jobReceipt(entry(), sources({ attemptDecisions })).run).toEqual(
			attemptDecisions,
		);
		expect(
			jobReceipt(
				entry(),
				sources({ attemptDecisions, jobs: [job({ needs: ["route"] })] }),
			).run,
		).toMatchObject({ status: "finished", matchedBy: "needs" });
	});

	it("prefers the job that needs the decision and ignores letter case in labels", () => {
		const receipt = jobReceipt(
			entry({ runner: "Depot-Ubuntu-24.04" }),
			sources({
				attemptDecisions: [entry({ job: "route-lint", jobId: "j2" })],
				jobs: [
					job({ id: 72, needs: ["route-lint"] }),
					job({ needs: ["route"] }),
				],
			}),
		);
		expect(receipt.run).toMatchObject({ jobId: 71, matchedBy: "needs" });
		expect(receipt.reservation).toMatchObject({ leaseId: "lease-1" });
	});

	it("attributes nothing when jobs, decisions or reservations cannot be told apart", () => {
		for (const ambiguous of [
			sources({ jobs: [job(), job({ id: 72 })], leases: [lease(FINAL)] }),
			sources({
				attemptDecisions: [entry(), entry({ job: "route-lint", jobId: "j2" })],
				leases: [lease(FINAL)],
			}),
		]) {
			const receipt = jobReceipt(entry(), ambiguous);
			for (const field of [
				receipt.run,
				receipt.reservation,
				receipt.estimate,
				receipt.observedUsage,
				receipt.reconciliation,
			])
				expect(field).toMatchObject({
					status: "unknown",
					reason: expect.stringContaining("share the label"),
				});
		}
		const leases = jobReceipt(
			entry(),
			sources({ leases: [lease(FINAL), lease({ ...FINAL, id: "lease-2" })] }),
		);
		expect(leases.run.status).toBe("finished");
		expect(leases.reservation).toMatchObject({
			status: "unknown",
			reason: expect.stringContaining("several reservations"),
		});
	});

	it("finds the lease that ran the job over one that was made for it", () => {
		const others = [
			lease({ id: "never-ran", state: "completed", actualJobId: 0 }),
			lease({ id: "ran-another", actualJobId: 99 }),
			lease({ id: "cancelled", state: "cancelled" }),
			lease({ id: "other-repository", repository: "octo/other" }),
		];
		expect(
			jobReceipt(
				entry(),
				sources({ leases: [...others, lease({ id: "ran-it", jobId: 50 })] }),
			).reservation,
		).toMatchObject({ leaseId: "ran-it" });
		const asked: string[] = [];
		const base = sources();
		const neverRan = jobReceipt(
			entry(),
			sources({
				leases: [
					lease({
						...FINAL,
						id: "never-ran",
						actualJobId: 0,
						provider: "blacksmith",
						runsOn: "blacksmith-2vcpu-ubuntu-2404",
					}),
				],
				rate: (provider, label) => {
					asked.push(`${provider} ${label}`);
					return base.rate(provider, label);
				},
			}),
		);
		expect(neverRan.reservation).toMatchObject({ leaseId: "never-ran" });
		expect(asked).toEqual([`depot ${DEPOT}`]);
		for (const part of [neverRan.observedUsage, neverRan.reconciliation])
			expect(part).toMatchObject({
				status: "unknown",
				reason: expect.stringContaining("seen running it"),
			});
	});

	it("explains a job that is unstored, unfinished, unreserved or refused", () => {
		const unstored = {
			status: "unknown",
			reason: "this relay keeps no run history",
		} as const;
		expect(jobReceipt(entry(), sources({ jobs: unstored }))).toMatchObject({
			run: unstored,
			reservation: unstored,
			estimate: unstored,
			observedUsage: unstored,
			reconciliation: unstored,
		});
		expect(
			jobReceipt(entry(), sources({ leases: [] })).reservation,
		).toMatchObject({ reason: expect.stringContaining("no reservation") });
		expect(
			jobReceipt(
				entry(),
				sources({ jobs: [job({ completedAtMs: undefined })] }),
			),
		).toMatchObject({
			run: { status: "unknown" },
			estimate: { status: "unknown" },
			reservation: { status: "recorded" },
		});
		expect(jobReceipt(entry({ outcome: "none" }), sources()).run).toEqual({
			status: "unknown",
			reason: "no runner has taken the job",
		});
	});
});
