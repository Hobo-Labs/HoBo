import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import type { DurableEventStore, FenceToken } from "@hobo/core";
import {
	createNodeSqliteDriver,
	SqliteJournal,
} from "@hobo/data-eventstore-sqlite";
import { expect, it, onTestFinished, vi } from "vitest";
import {
	ReasonRecordSchema,
	ReconcileObservationRecordSchema,
	ReconcileStatus,
	SetRecordSchema,
} from "../../src/_generated/cd_pb.js";
import type { Refusal } from "../../src/ports.js";
import { isJsonObject } from "../../src/promotion/journal.js";
import type { DeliveryProposal } from "../../src/service/delivery-actions.js";
import {
	createReleaseIncidents,
	type ReleaseIncidentNotice,
	type ReleaseWatchOptions,
	type ReleaseWatchOutcome,
	type ReleaseWatchSubject,
} from "../../src/telemetry/release-incidents.js";
import {
	AGENT,
	APPROVER,
	camp,
	context,
	MINUTE,
	TENANT,
} from "../authz/memory-store.js";
import { asReconciler } from "../journal.js";

const START = Date.parse("2026-11-12T00:00:00.000Z");
const campId = camp("edge/staging");
const principal = { kind: "service", id: "cd-host" } as const;
const OLD = `sha256:${"a".repeat(64)}`;
const NEW = `sha256:${"b".repeat(64)}`;
const release = (digest: string, name: string) => ({
	version: name,
	revision: name,
	digest,
	commit: "c".repeat(40),
	ciRun: `gate-${name}`,
	promotionId: `promotion-${name}`,
});
const subject: ReleaseWatchSubject = {
	project: "shop",
	service: "api",
	exposedAtMs: START - 30_000,
	deployment: {
		stationId: "station",
		yardId: "edge",
		campId,
		provider: "fake",
		region: "local",
		baseline: release(OLD, "old"),
		candidate: release(NEW, "new"),
	},
};

type Fault =
	| "none"
	| "regression"
	| "outage"
	| "unreachable"
	| "crashed"
	| "blackout"
	| "stuck";

function world(change: Partial<ReleaseWatchOptions> = {}) {
	const dir = mkdtempSync(join(tmpdir(), "release-watch-"));
	const drivers: ReturnType<typeof createNodeSqliteDriver>[] = [];
	onTestFinished(() => {
		for (const driver of drivers) driver.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const w = {
		now: START,
		fault: "none" as Fault,
		live: true,
		serving: NEW,
		fence: 0n,
		notices: [] as ReleaseIncidentNotice[],
		outcomes: [] as ReleaseWatchOutcome[],
		proposals: [] as DeliveryProposal[],
		asked: [] as string[],
		withdrawn: [] as string[],
		refuseNotices: 0,
		readTakesMs: 0,
		refuseWithdrawal: false,
		transferOnRead: false,
		hangReads: false,
		requests: 600,
		limit: 0.05,
		propose: undefined as Refusal | undefined,
	};
	function open() {
		const driver = createNodeSqliteDriver({ path: join(dir, "cd.sqlite") });
		drivers.push(driver);
		const journal = new SqliteJournal(driver, {
			clock: { now: () => new Date(w.now).toISOString() },
		});
		const store: DurableEventStore = journal;
		const fence = (++w.fence).valueOf() as FenceToken;
		const incidents = createReleaseIncidents(
			{
				campId,
				environment: "staging",
				response: "observe",
				agent: AGENT,
				limits: { errors: w.limit, minRequests: 20, lagSeconds: 120 },
				availability: {
					http: async ({ url }) => {
						if (
							w.fault === "unreachable" ||
							(w.fault === "crashed" && url.endsWith("/new"))
						)
							throw new Error("no route");
						return {
							status: w.fault === "outage" ? 503 : 200,
							headers: {},
							body: "",
						};
					},
					baseline: "https://edge.example/old",
					candidate: "https://edge.example/new",
					egress: {
						allowedHosts: ["edge.example"],
						allowedPathPrefixes: ["/"],
						maxTimeoutMs: 1000,
						maxResponseBytes: 1024,
					},
				},
				live: async () => (w.live ? subject : undefined),
				errors: async (buildId, atMs) => {
					w.now += w.readTakesMs;
					if (w.hangReads) await new Promise(() => {});
					if (w.fault === "blackout") return undefined;
					const bad =
						atMs > START &&
						(w.fault === "outage" ||
							((w.fault === "regression" || w.fault === "crashed") &&
								buildId === NEW));
					return { rate: bad ? 0.4 : 0.001, requests: w.requests };
				},
				notify: async (notice) => {
					if (w.refuseNotices > 0) {
						w.refuseNotices -= 1;
						throw new Error("receiver down");
					}
					w.notices.push(notice);
				},
				actions: {
					propose: async (action, ctx) => {
						if (action.verb !== "abort") throw new Error(action.verb);
						if (w.propose) return w.propose;
						w.asked.push(`${ctx.principal.id} ${action.verb} ${action.id}`);
						if (w.proposals.length === 0)
							w.proposals.push({
								state: "awaiting-approval",
								proposal: {
									proposalId: "proposal_1",
									action,
									proposedBy: `${ctx.principal.kind}:${ctx.principal.id}`,
								},
							} as DeliveryProposal);
						return {
							ok: true,
							value: { status: "proposed", id: "proposal_1" },
						} as never;
					},
					proposals: async () => {
						if (w.transferOnRead) w.fence++;
						return w.proposals;
					},
					withdraw: async ({ id }, ctx) => {
						if (w.refuseWithdrawal)
							return {
								ok: false,
								reasons: [create(ReasonRecordSchema, { code: "authz-denied" })],
							};
						w.withdrawn.push(`${ctx.principal.id} ${id}`);
						return { ok: true, value: { status: "rejected", id } } as never;
					},
				},
				onOutcome: (outcome) => w.outcomes.push(outcome),
				...change,
			},
			{
				store,
				tenant: TENANT,
				principal,
				desired: {
					current: async () =>
						create(SetRecordSchema, {
							campId,
							setId: `set-${w.serving === NEW ? "new" : "old"}`,
							buildId: w.serving,
							createdAt: new Date(START - MINUTE).toISOString(),
						}),
					status: async () =>
						create(ReconcileObservationRecordSchema, {
							campId,
							setId: `set-${w.serving === NEW ? "new" : "old"}`,
							status:
								w.fault === "stuck"
									? ReconcileStatus.DRIFTED
									: ReconcileStatus.CONVERGED,
						}),
				},
				lease: () => ({
					reconcilerId: asReconciler("conductor"),
					campId,
					holderId: `host-${fence}`,
					fence: w.fence as FenceToken,
					expiresAtMs: Number.MAX_SAFE_INTEGER,
				}),
			},
		);
		const ctx = { ...context(() => w.now), principal };
		return {
			store,
			incidents,
			ctx,
			async step() {
				const report = await incidents.observe(ctx);
				await incidents.deliver(ctx).catch(() => 0);
				return report;
			},
		};
	}
	let host = open();
	async function minutes(count: number) {
		let status = "";
		for (let i = 0; i < count; i += 1) {
			w.now = Math.floor(w.now / MINUTE) * MINUTE + MINUTE;
			for (const second of [2, 10, 26]) {
				w.now = Math.floor(w.now / MINUTE) * MINUTE + second * 1000;
				({ status } = await host.step());
			}
		}
		return status;
	}
	async function until(done: () => boolean) {
		const from = w.now;
		for (let i = 0; i < 30; i += 1) {
			if (done()) return Math.floor((w.now - from) / MINUTE);
			await minutes(1);
		}
		throw new Error(`not reached: ${JSON.stringify([w.notices, w.outcomes])}`);
	}
	return {
		w,
		minutes,
		until,
		skip: (count: number) => {
			w.now += count * MINUTE;
		},
		step: () => host.step(),
		host: () => host,
		async recovery() {
			const kinds: unknown[] = [];
			for await (const { event } of host.store.readAll({ limit: 500 }))
				if (event.type === "cd.RecoveryRecorded" && isJsonObject(event.data))
					kinds.push(event.data.kind);
			return kinds.filter((kind) => kind !== "sample");
		},
		restart: () => {
			host = open();
		},
		approve() {
			const [view] = w.proposals;
			w.proposals = [
				{
					...view,
					decided: { decisionId: "decision-1", decidedBy: APPROVER.id },
					settled: {
						outcome: "applied",
						settledAt: new Date(w.now).toISOString(),
					},
				} as DeliveryProposal,
			];
			w.live = false;
			w.serving = OLD;
		},
	};
}

it.each([
	["regression", "application"],
	["outage", "mixed"],
	["unreachable", "telemetry-gap"],
	["blackout", "telemetry-gap"],
	["stuck", "control"],
] as const)(
	"reports one %s as one incident, and its end",
	async (fault, signal) => {
		const { w, minutes, until, restart } = world();
		expect(await minutes(8)).toBe("watching");
		w.fault = fault;
		await until(() => w.notices.length > 0);
		await minutes(2);
		restart();
		await minutes(1);
		w.fault = "none";
		restart();
		await until(() => w.outcomes.length > 0);
		const incident = w.notices[0]?.incident;
		expect(new Set(w.notices.map((notice) => notice.incident)).size).toBe(1);
		expect(new Set(w.notices.map(({ key }) => key)).size).toBe(
			w.notices.length,
		);
		expect(w.outcomes).toMatchObject([{ incident, result: "recovered" }]);
		expect(w.notices.map((notice) => notice.signal)).toContain(signal);
		expect(w.asked).toEqual([]);
		expect(await minutes(6)).toBe("watching");
		expect(w.outcomes).toHaveLength(1);
	},
);

it("asks a person before it stops a canary and follows the recovery across restarts", async () => {
	const { w, minutes, until, restart, approve, recovery } = world({
		response: "supervised",
	});
	w.fault = "regression";
	await until(() => w.proposals.length > 0);
	expect(new Set(w.asked)).toEqual(
		new Set([`${AGENT.id} abort promotion-new`]),
	);
	expect(await minutes(3)).toBe("incident");
	restart();
	approve();
	expect(await minutes(3)).toBe("recovering");
	restart();
	await until(() => w.outcomes.length > 0);
	expect(w.outcomes).toMatchObject([
		{ signal: "application", result: "recovered" },
	]);
	expect(w.notices).toHaveLength(1);
	expect(await recovery()).toEqual(["alert", "action", "verified"]);
	restart();
	expect(await minutes(3)).toBe("recovered");
	expect(w.outcomes).toHaveLength(1);
});

it("follows an approval that was given while no host was running", async () => {
	const { w, minutes, until, restart, approve, skip, recovery } = world({
		response: "supervised",
	});
	await minutes(8);
	w.fault = "regression";
	await until(() => w.proposals.length > 0);
	skip(8);
	approve();
	w.fault = "none";
	skip(2);
	restart();
	await until(() => w.outcomes.length > 0);
	expect(w.outcomes).toMatchObject([{ result: "recovered" }]);
	expect(await recovery()).toEqual(["alert", "action", "verified"]);
});

it("resumes in the approval minute without backdating a recovery sample", async () => {
	const { w, minutes, until, restart, skip, approve, step, recovery } = world({
		response: "supervised",
	});
	await minutes(8);
	w.fault = "regression";
	await until(() => w.proposals.length > 0);
	skip(2);
	approve();
	restart();
	expect((await step()).status).toBe("recovering");
	expect(await minutes(4)).toBe("recovering");
	await minutes(1);
	expect(w.outcomes).toMatchObject([{ result: "recovered" }]);
	expect(await recovery()).toEqual(["alert", "action", "verified"]);
});

it("does not take missed minutes as proof of recovery", async () => {
	const { w, minutes, until, restart, skip } = world();
	await minutes(8);
	w.fault = "stuck";
	await until(() => w.notices.length > 0);
	w.live = false;
	skip(10);
	restart();
	expect(await minutes(2)).toBe("recovering");
	expect(w.outcomes).toEqual([]);
});

it("keeps an incident open when the service fails again as the canary ends", async () => {
	const { w, minutes, until } = world();
	await minutes(8);
	w.fault = "regression";
	await until(() => w.notices.length > 0);
	w.fault = "none";
	await minutes(6);
	expect(w.outcomes).toEqual([]);
	w.live = false;
	w.fault = "blackout";
	expect(await minutes(2)).toBe("recovering");
});

it("keeps following an incident after its limits and response change", async () => {
	const { w, minutes, until, restart } = world();
	await minutes(8);
	w.fault = "regression";
	await until(() => w.notices.length > 0);
	await minutes(1);
	w.limit = 0.1;
	restart();
	await minutes(1);
	w.fault = "none";
	await until(() => w.outcomes.length > 0);
	expect(w.outcomes).toMatchObject([{ result: "recovered" }]);
});

it("treats a malformed or thin reading as missing and ends the incident unverified", async () => {
	const { w, minutes, until, restart } = world();
	w.requests = 10.5;
	await until(() => w.notices.length > 0);
	expect(w.notices[0]?.signal).toBe("telemetry-gap");
	w.requests = 10;
	w.live = false;
	restart();
	expect(await minutes(10)).toBe("recovering");
	expect(await minutes(22)).toBe("unverified");
	expect(w.outcomes).toMatchObject([{ result: "unverified" }]);
});

it("does not page for a brief drift just after a restart", async () => {
	const { w, minutes, restart } = world();
	await minutes(60);
	restart();
	w.fault = "stuck";
	expect(await minutes(2)).toBe("watching");
	expect(w.notices).toEqual([]);
});

it("says who must approve, or why nobody was asked", async () => {
	const { w, minutes, until, step } = world({ response: "supervised" });
	await minutes(8);
	w.fault = "regression";
	w.propose = {
		ok: false,
		reasons: [create(ReasonRecordSchema, { code: "authz-denied" })],
	};
	await until(() => w.notices.length > 0);
	expect((await step()).detail).toContain("abort refused with authz-denied");
	w.propose = undefined;
	await minutes(1);
	expect((await step()).detail).toContain("approval of proposal_1");
});

it("asks for the abort once a restart's missed minutes have passed", async () => {
	const { w, minutes, until, restart, skip } = world({
		response: "supervised",
	});
	await minutes(8);
	w.fault = "regression";
	skip(2);
	restart();
	await until(() => w.proposals.length > 0);
	expect(w.notices.map(({ signal }) => signal)).toEqual([
		"telemetry-gap",
		"application",
	]);
	expect(new Set(w.notices.map(({ incident }) => incident)).size).toBe(1);
});

it.each([15, 45, 58])(
	"stays quiet on a healthy canary when the host starts %i seconds into a minute",
	async (seconds) => {
		const { w, minutes, step } = world();
		w.now += 3 * MINUTE + seconds * 1000;
		await step();
		expect(await minutes(12)).toBe("watching");
		expect(w.notices).toEqual([]);
	},
);

it.each([
	[22, 1000],
	[28, 1000],
	[28, 5000],
])(
	"stays quiet when a start at second %i has to catch up at %i ms a read",
	async (seconds, readTakesMs) => {
		const { w, minutes, step, skip } = world();
		w.now += 5 * MINUTE + seconds * 1000;
		w.readTakesMs = readTakesMs;
		await step();
		await step();
		w.readTakesMs = 0;
		expect(await minutes(12)).toBe("watching");
		expect(w.notices).toEqual([]);
		skip(3);
		await minutes(1);
		expect(w.notices).toMatchObject([{ signal: "telemetry-gap" }]);
	},
);

it.each([10, 60])(
	"reports one gap after a late start and a %i-minute outage",
	async (outage) => {
		const { w, step, skip, restart } = world();
		w.now += 5 * MINUTE + 45_000;
		await step();
		expect(w.notices).toEqual([]);
		skip(outage);
		restart();
		await step();
		expect(w.notices).toMatchObject([{ signal: "telemetry-gap" }]);
		restart();
		await step();
		expect(w.notices).toMatchObject([{ signal: "telemetry-gap" }]);
	},
);

it("reports a telemetry gap when error rates never answer", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	onTestFinished(() => {
		vi.useRealTimers();
	});
	const { w, minutes, host } = world();
	await minutes(8);
	w.hangReads = true;
	for (let step = 0; step < 20 && w.notices.length === 0; step += 1) {
		const { incidents, ctx } = host();
		const observed = incidents.observe(ctx);
		await vi.advanceTimersByTimeAsync(10_000);
		await observed;
		await incidents.deliver(ctx);
		w.now += 10_000;
	}
	expect(w.notices).toMatchObject([{ signal: "telemetry-gap" }]);
});

it("asks to abort a canary that crashed and cannot be reached", async () => {
	const { w, minutes, until } = world({ response: "supervised" });
	await minutes(8);
	w.fault = "crashed";
	await until(() => w.proposals.length > 0);
	expect(w.notices.map(({ signal }) => signal)).not.toContain("telemetry-gap");
});

it("retries a refused withdrawal before recording recovery", async () => {
	const { w, minutes, until, restart } = world({ response: "supervised" });
	await minutes(8);
	w.fault = "regression";
	await until(() => w.proposals.length > 0);
	w.fault = "none";
	w.refuseWithdrawal = true;
	await expect(until(() => w.outcomes.length > 0)).rejects.toThrow(
		"still awaiting approval",
	);
	expect(w.outcomes).toEqual([]);
	expect(w.withdrawn).toEqual([]);
	w.refuseWithdrawal = false;
	restart();
	await until(() => w.outcomes.length > 0);
	expect(w.withdrawn).toEqual([`${AGENT.id} proposal_1`]);
	expect(w.outcomes).toMatchObject([{ result: "recovered" }]);
});

it("does not withdraw after the lease moves during the proposal read", async () => {
	const { w, minutes, until } = world({ response: "supervised" });
	await minutes(8);
	w.fault = "regression";
	await until(() => w.proposals.length > 0);
	w.live = false;
	w.serving = `sha256:${"d".repeat(64)}`;
	w.transferOnRead = true;
	await expect(minutes(1)).rejects.toThrow("lease is not held");
	expect(w.withdrawn).toEqual([]);
	expect(w.outcomes).toEqual([]);
});

it("does not propose an abort from one request while both versions are failing", async () => {
	const { w, minutes, until } = world({ response: "supervised" });
	await minutes(8);
	w.fault = "outage";
	await until(() => w.notices.length > 0);
	expect(w.asked).toEqual([]);
	w.requests = 1;
	w.fault = "regression";
	await minutes(1);
	expect(w.asked).toEqual([]);
});

it("withdraws its request when the canary recovers before anyone answers", async () => {
	const { w, minutes, until } = world({ response: "supervised" });
	await minutes(8);
	w.fault = "regression";
	await until(() => w.proposals.length > 0);
	expect(w.withdrawn).toEqual([]);
	w.fault = "none";
	await until(() => w.outcomes.length > 0);
	expect(w.withdrawn).toEqual([`${AGENT.id} proposal_1`]);
});

it("allows two quiet minutes and reports a gap at the third", async () => {
	const { w, minutes } = world();
	await minutes(8);
	w.requests = 10;
	expect(await minutes(2)).toBe("watching");
	expect(w.notices).toEqual([]);
	await minutes(2);
	expect(w.notices).toMatchObject([{ signal: "telemetry-gap" }]);
});

it("asks nobody to stop a canary when the old version fails too", async () => {
	const { w, minutes, until } = world({ response: "supervised" });
	await minutes(8);
	w.fault = "outage";
	await until(() => w.notices.length > 0);
	await minutes(5);
	expect(w.asked).toEqual([]);
});

it("proves recovery from an outage that began with the canary", async () => {
	const { w, minutes, until } = world();
	w.fault = "outage";
	await until(() => w.notices.length > 0);
	w.live = false;
	w.serving = OLD;
	expect(await minutes(3)).toBe("recovering");
	w.fault = "none";
	expect(await until(() => w.outcomes.length > 0)).toBe(5);
	expect(w.outcomes).toMatchObject([{ result: "recovered" }]);
});

it("ends an incident as superseded when another version replaces both", async () => {
	const { w, minutes, until } = world();
	await minutes(8);
	w.fault = "regression";
	await until(() => w.notices.length > 0);
	w.live = false;
	w.serving = `sha256:${"d".repeat(64)}`;
	expect(await minutes(1)).toBe("superseded");
	expect(w.outcomes).toMatchObject([{ result: "superseded" }]);
});

it("delivers a notice while a metric read hangs, and again after the receiver fails", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	onTestFinished(() => {
		vi.useRealTimers();
	});
	const { w, minutes, host } = world();
	await minutes(8);
	w.fault = "regression";
	w.refuseNotices = Number.POSITIVE_INFINITY;
	expect(await minutes(5)).toBe("incident");
	expect(w.notices).toEqual([]);
	w.hangReads = true;
	w.now += MINUTE;
	const { incidents, ctx } = host();
	const observed = incidents.observe(ctx);
	w.refuseNotices = 0;
	expect(await incidents.deliver(ctx)).toBe(1);
	expect(await incidents.deliver(ctx)).toBe(0);
	expect(w.notices).toMatchObject([{ signal: "application", campId }]);
	await vi.advanceTimersByTimeAsync(10_000);
	expect(await observed).toMatchObject({ status: "incident" });
});

it.each([
	["production", { environment: "production" }],
	["a person as the proposer", { agent: APPROVER }],
	["no way to record approval", { actions: undefined }],
] as const)("refuses a supervised response for %s", (_, change) => {
	expect(() =>
		world({
			response: "supervised",
			...change,
		} as Partial<ReleaseWatchOptions>),
	).toThrow("staging Camps only");
	expect(() => world(change as Partial<ReleaseWatchOptions>)).not.toThrow();
});
