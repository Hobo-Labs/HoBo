import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type DurableEventStore,
	type FenceToken,
	StaleFenceError,
} from "@hobo/core";
import {
	createNodeSqliteDriver,
	SqliteJournal,
} from "@hobo/data-eventstore-sqlite";
import { afterEach, expect, it, vi } from "vitest";
import {
	RolloutStrategy,
	VerificationVerdict,
} from "../../src/_generated/cd_pb.js";
import { createHarnessRolloutEngine } from "../../src/adapters/harness.js";
import type {
	ReconcilerId,
	RolloutId,
	TrafficShifter,
} from "../../src/ports.js";
import { createDeliveryAdvisor } from "../../src/rollout/advisor.js";
import {
	CANARY_TRIAL_CONFIRM_MS,
	CANARY_TRIAL_COOLDOWN_MS,
	type CanaryTrialGrant,
	type CanaryTrialMode,
	type CanaryTrialOptions,
	createCanaryTrial,
	readCanaryTrials,
} from "../../src/rollout/canary-trial.js";
import { ROLLOUT_LEDGER } from "../../src/rollout/journal.js";
import {
	CANARY_TRIAL_SETTLE_MS,
	createRolloutOrchestrator,
} from "../../src/rollout/orchestrator.js";
import { createReleaseMonitor } from "../../src/telemetry/observations.js";
import {
	camp,
	clock,
	context,
	FakeApprovals,
	FakeDesired,
	FakeTraffic,
	FakeVerification,
	FakeWindows,
	OPERATOR,
	promotion,
	RecordingTelemetry,
	spec,
	TENANT,
} from "./fakes.js";

const STAGING = camp("stage-a");
const FRESH = `sha256:${"a".repeat(64)}`;
const OLD = `sha256:${"b".repeat(64)}`;
const POLICY = `sha256:${"c".repeat(64)}`;
const DURATION = 60_000;
const AGENT = { kind: "agent", id: "trial-agent" } as const;
const PASSING = {
	ci: true,
	provenance: true,
	reversalTested: true,
	dataCompatible: true,
	capacity: true,
	window: true,
	posture: true,
	budget: true,
};

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

class Killed extends Error {}

function killable(store: DurableEventStore, appends: number) {
	let left = appends;
	const alive = () => {
		if (left <= 0) throw new Killed("process killed");
	};
	const mortal: DurableEventStore = {
		async append(...args) {
			alive();
			const result = await store.append(...args);
			left -= 1;
			alive();
			return result;
		},
		read(...args) {
			alive();
			return store.read(...args);
		},
		readAll: (options) => store.readAll(options),
		commit: (request) => store.commit(request),
		subscribe: (filter, handler) => store.subscribe(filter, handler),
		snapshot: (streamId, state, seq) => store.snapshot(streamId, state, seq),
	};
	return mortal;
}

async function world(
	input: Readonly<{
		mode?: CanaryTrialMode;
		baselineErrors?: number;
		errorTraffic?: number;
	}> = {},
) {
	const time = clock();
	const { now, advance } = time;
	const dir = mkdtempSync(join(tmpdir(), "canary-trial-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	const store = new SqliteJournal(
		createNodeSqliteDriver({ path: join(dir, "cd.db") }),
		{ clock: { now: () => new Date(now()).toISOString() } },
	);
	cleanups.push(() => store.close());
	const traffic = new FakeTraffic();
	const verification = new FakeVerification(() => "pending");
	const desired = new FakeDesired();
	desired.promoted(STAGING, FRESH);
	const target = await desired.current(STAGING);
	const status = await desired.status(STAGING);
	const prior = desired.sets.get(target?.predecessorSetId ?? "");
	if (!target || !prior || !status) throw new Error("missing staging Set");
	prior.buildId = OLD;
	for (const set of [prior, target]) {
		set.tenant = TENANT;
		set.environment = "staging";
		set.gateDecisionId = "gate";
		set.resolvedSetDigest = set.buildId;
	}
	status.fenceToken = "1";
	const windows = new FakeWindows();
	const ctx = context(now, { kind: "service", id: "cd" });
	const ports = {
		tenant: TENANT,
		now,
		verification,
		windows,
		desired,
		approvals: new FakeApprovals(),
		telemetry: new RecordingTelemetry(),
	};
	const orchestrate = (
		journal: DurableEventStore,
		shifter: TrafficShifter = traffic,
	) =>
		createRolloutOrchestrator({
			...ports,
			store: journal,
			traffic: shifter,
			engine: createHarnessRolloutEngine({
				store: journal,
				tenant: TENANT,
				now,
			}),
		});
	const rollouts = orchestrate(store);
	const planned = await rollouts.plan(
		{
			promotion: promotion({
				targets: [STAGING],
				build: FRESH,
				strategy: RolloutStrategy.CANARY,
			}),
			obligations: [],
			verification: spec(),
			stagePercents: [5, 25, 50, 100],
			windows: ["staging"],
		},
		ctx,
	);
	if (!planned.ok) throw new Error("fixture plan refused");
	const plan = planned.value;
	const rolloutId = plan.rolloutId as RolloutId;
	expect(await rollouts.run(plan, ctx)).toMatchObject({
		status: "running",
		percent: 5,
	});
	advance(60_000);

	const common = {
		tenant: TENANT,
		service: "api",
		project: "cart",
		environment: "staging",
	};
	const release = {
		version: "1",
		revision: "v1",
		digest: OLD,
		commit: "a".repeat(40),
		promotionId: "old",
		ciRun: "run1",
	};
	const grants = { approved: false, change: {} as Partial<CanaryTrialGrant> };
	const asked: string[] = [];
	const down = { advise: false, measure: false };
	const hang = () => new Promise<never>(() => undefined);

	const options: CanaryTrialOptions = {
		campId: STAGING,
		environment: "staging",
		agent: AGENT,
		operator: OPERATOR.id,
		observer: "edge-probe",
		policyDigest: POLICY,
		mode: input.mode ?? "manual",
		durationMs: DURATION,
		async advise(subject, agentCtx) {
			if (down.advise) return hang();
			status.observedAt = new Date(now()).toISOString();
			const monitor = createReleaseMonitor({
				...common,
				layer: "application",
				metric: "errors",
				deployment: {
					stationId: "s",
					yardId: "y",
					campId: STAGING,
					provider: "aws",
					region: "east",
					baseline: release,
					candidate: {
						...release,
						version: "2",
						revision: "v2",
						digest: FRESH,
						promotionId: subject.promotionId,
					},
				},
			});
			for (let i = 4; i >= 0; i -= 1) {
				const atMs = now() - 60_000 * i;
				const point = {
					atMs,
					unit: "1",
					traffic: input.errorTraffic ?? 1000,
					attributes: {},
				};
				const at = context(() => atMs);
				await monitor.baseline(
					{ ...point, value: input.baselineErrors ?? 0 },
					at,
				);
				await monitor.candidate({ ...point, value: 0.2 }, at);
			}
			return createDeliveryAdvisor({
				...common,
				campId: STAGING,
				current: subject.current,
				predecessor: subject.predecessor,
				policyDigest: POLICY,
				limit: 0.01,
				minTraffic: 100,
				monitor,
				desired,
				checks: async () => PASSING,
			})(agentCtx);
		},
		async measure({ sinceMs }) {
			if (down.measure) return hang();
			const active = traffic.active.get(STAGING) ?? "";
			return {
				source: "edge-probe",
				fromMs: sinceMs,
				atMs: now(),
				candidatePercent: active.endsWith(":p0") ? 0 : 5,
				requests: 1000,
			};
		},
		async authorize(request) {
			asked.push(request.scope);
			return grants.approved
				? {
						id: "proposal_1",
						owner: OPERATOR.id,
						mode: request.mode,
						scope: request.scope,
						issuedAtMs: now(),
						expiresAtMs: now() + 600_000,
						...grants.change,
					}
				: undefined;
		},
	};
	let fence = 0n;
	const boot = (
		journal: DurableEventStore = store,
		change: Partial<CanaryTrialOptions> = {},
		elapsed?: () => number,
	) => {
		fence += 1n;
		const lease = {
			reconcilerId: "cd" as ReconcilerId,
			campId: STAGING,
			holderId: `host-${fence}`,
			fence: fence as FenceToken,
			expiresAtMs: Number.MAX_SAFE_INTEGER,
		};
		const host = { leased: true };
		const orchestrator = orchestrate(journal);
		const trial = createCanaryTrial(
			{ ...options, ...change },
			{
				store: journal,
				tenant: TENANT,
				trials: orchestrator.trials,
				desired,
				lease: () => (host.leased ? lease : undefined),
				...(elapsed && { elapsed }),
			},
		);
		return { trial, orchestrator, host };
	};
	const journaled = async () =>
		(await readCanaryTrials(store, TENANT, STAGING)).attempts.map(
			({ state, verified }) => ({ state, verified }),
		);
	const states = async () => {
		const seen: string[] = [];
		for await (const { event } of store.readAll({ limit: 500 }))
			if (event.type === "cd.CanaryTrialRecorded")
				seen.push((event.data as { state: string }).state);
		return seen;
	};
	return {
		advance,
		boot,
		ctx,
		desired,
		down,
		asked,
		grants,
		journaled,
		now,
		plan,
		rolloutId,
		states,
		store,
		traffic,
		verification,
		windows,
	};
}

type World = Awaited<ReturnType<typeof world>>;
type Host = ReturnType<World["boot"]>;

async function drive(w: World, { trial }: Host, steps: number) {
	for (let i = 0; i < steps; i += 1) {
		w.advance(1000);
		await trial.guard(w.ctx);
		await trial.confirm(w.ctx);
	}
}

it.each(["manual", "preauthorized"] as const)(
	"runs one %s reduction after an operator's grant, restores at the deadline and lets the rollout continue",
	async (mode) => {
		const w = await world({ mode });
		const host = w.boot();
		const { trial, orchestrator } = host;
		expect(await trial.seek(w.ctx)).toBe("awaiting-approval");
		expect(w.traffic.percents(STAGING)).toEqual([5]);
		w.grants.approved = true;
		expect(await trial.seek(w.ctx)).toBe("reserved");
		expect(new Set(w.asked).size).toBe(1);
		await drive(w, host, 3);
		expect(await w.journaled()).toEqual([
			{ state: "confirmed", verified: true },
		]);
		w.verification.script = () => VerificationVerdict.PASS;
		await orchestrator.tick(w.ctx);
		expect(await orchestrator.get(w.rolloutId)).toMatchObject({
			status: "running",
			reasons: [{ code: "rollout-trial-open" }],
		});
		expect(w.traffic.percents(STAGING)).toEqual([5, 0]);
		w.advance(DURATION);
		await drive(w, host, 4);
		expect(await w.states()).toEqual([
			"reserved",
			"reduced",
			"confirmed",
			"restoring",
			"restored",
			"completed",
		]);
		expect(w.traffic.percents(STAGING)).toEqual([5, 0, 5]);
		expect(await trial.seek(w.ctx)).toBe("spent");
		w.advance(CANARY_TRIAL_COOLDOWN_MS);
		expect(await trial.seek(w.ctx)).toBe("spent");
	},
);

it("restores once and never reduces twice when the host is killed after any journal write", async () => {
	const outcomes = new Set<string>();
	for (let writes = 1; ; writes += 1) {
		const w = await world();
		w.grants.approved = true;
		const first = w.boot(killable(w.store, writes));
		let killed = false;
		try {
			await first.trial.seek(w.ctx);
			await drive(w, first, 2);
			w.advance(DURATION);
			await drive(w, first, 4);
		} catch (error) {
			expect(error).toBeInstanceOf(Killed);
			killed = true;
		}
		const second = w.boot();
		w.advance(30_000);
		await drive(w, second, 2);
		w.advance(DURATION);
		await drive(w, second, 4);
		await second.trial.seek(w.ctx);
		const shares = w.traffic.percents(STAGING);
		expect(shares.filter((share) => share === 0).length).toBeLessThan(2);
		expect(w.traffic.active.get(STAGING)).toMatch(/:p5$/);
		const [attempt, ...others] = await w.journaled();
		expect(others).toEqual([]);
		outcomes.add(attempt?.state ?? "none");
		expect(await second.orchestrator.get(w.rolloutId)).toMatchObject({
			reasons: [],
		});
		if (!killed) break;
	}
	expect(outcomes).toEqual(new Set(["abandoned", "completed", "escalated"]));
});

it("resolves a reduction whose acknowledgement was lost by observation", async () => {
	const w = await world();
	w.grants.approved = true;
	const host = w.boot();
	const shift = w.traffic.shift.bind(w.traffic);
	w.traffic.shift = async (input) => {
		await shift(input);
		throw new Error("connection reset after the provider applied the plan");
	};
	await host.trial.seek(w.ctx);
	await drive(w, host, 2);
	w.advance(DURATION);
	await drive(w, host, 4);
	expect(w.traffic.percents(STAGING)).toEqual([5, 0, 5]);
	expect(await w.journaled()).toEqual([{ state: "completed", verified: true }]);
});

it("restores at the deadline while the advisor and the traffic probe hang, then escalates the unverified trial", async () => {
	const w = await world();
	w.grants.approved = true;
	const { trial } = w.boot();
	await trial.seek(w.ctx);
	w.down.advise = true;
	w.down.measure = true;
	for (const ms of [1000, DURATION, 1000]) {
		w.advance(ms);
		await trial.guard(w.ctx);
	}
	expect(w.traffic.percents(STAGING)).toEqual([5, 0, 5]);
	expect(await w.journaled()).toEqual([{ state: "restored", verified: false }]);
	w.advance(CANARY_TRIAL_CONFIRM_MS + 1);
	await trial.guard(w.ctx);
	expect(await trial.guard(w.ctx)).toBe("halted");
	expect(await w.journaled()).toEqual([
		{ state: "escalated", verified: false },
	]);
});

it("reports a trial that cannot judge the release instead of a healthy one", async () => {
	const w = await world({ errorTraffic: 99 });
	expect(await w.boot().trial.seek(w.ctx)).toBe("unassessed");
});

it("ignores a shared-dependency outage that raises errors on both versions", async () => {
	const w = await world({ baselineErrors: 0.2 });
	w.grants.approved = true;
	expect(await w.boot().trial.seek(w.ctx)).toBe("watching");
	expect(w.asked).toEqual([]);
	expect(await w.journaled()).toEqual([]);
	expect(w.traffic.percents(STAGING)).toEqual([5]);
});

it("refuses any target but an owned staging canary and any grant but the operator's", async () => {
	const w = await world();
	for (const change of [
		{ environment: "production" },
		{ operator: AGENT.id },
		{ observer: OPERATOR.id },
		{ durationMs: 120_001 },
		{ agent: { kind: "service", id: "cd" } as const },
	])
		expect(() => w.boot(w.store, change)).toThrow(RangeError);
	expect(await w.boot(w.store, { mode: "shadow" }).trial.seek(w.ctx)).toBe(
		"shadow",
	);
	w.grants.approved = true;
	const { trial, host } = w.boot();
	for (const change of [
		{ owner: AGENT.id },
		{ scope: "0".repeat(64) },
		{ mode: "preauthorized" as const },
		{ expiresAtMs: w.now() + DURATION - 1 },
		{ expiresAtMs: w.now() + 3_600_001 },
		{ issuedAtMs: w.now() + 1 },
	]) {
		w.grants.change = change;
		expect(await trial.seek(w.ctx)).toBe("denied");
	}
	w.grants.change = {};
	w.windows.open = false;
	expect(await trial.seek(w.ctx)).toBe("idle");
	w.windows.open = true;
	const set = await w.desired.current(STAGING);
	if (!set) throw new Error("missing Set");
	set.environment = "production";
	expect(await trial.seek(w.ctx)).toBe("idle");
	set.environment = "staging";
	host.leased = false;
	expect(await trial.seek(w.ctx)).toBe("no-lease");
	expect(await w.journaled()).toEqual([]);
	expect(w.traffic.percents(STAGING)).toEqual([5]);
});

it.each(["lease loss", "cancellation", "expiry"])(
	"does not reduce traffic after %s during the trial start write",
	async (cause) => {
		const w = await world();
		w.grants.approved = true;
		const first = w.boot();
		const controller = new AbortController();
		const append = w.store.append.bind(w.store);
		w.store.append = async (...args) => {
			const result = await append(...args);
			if (args[1][0]?.type === ROLLOUT_LEDGER.trialStarted) {
				if (cause === "lease loss") first.host.leased = false;
				else if (cause === "cancellation") controller.abort();
				else w.advance(DURATION);
			}
			return result;
		};
		await first.trial.seek({ ...w.ctx, signal: controller.signal });
		expect(w.traffic.percents(STAGING)).toEqual([5]);
	},
);

it("fences out the host that lost the Camp lease", async () => {
	const w = await world();
	w.grants.approved = true;
	const stale = w.boot();
	await stale.trial.seek(w.ctx);
	const owner = w.boot();
	await drive(w, owner, 2);
	w.advance(DURATION);
	await expect(stale.trial.guard(w.ctx)).rejects.toBeInstanceOf(
		StaleFenceError,
	);
	await drive(w, owner, 4);
	expect(await w.journaled()).toEqual([{ state: "completed", verified: true }]);
});

it("gives way to an operator's rollback without returning traffic to the candidate", async () => {
	const w = await world();
	w.grants.approved = true;
	const host = w.boot();
	await host.trial.seek(w.ctx);
	await drive(w, host, 1);
	await host.orchestrator.rollback(
		{ rolloutId: w.rolloutId, reason: "operator abort" },
		w.ctx,
	);
	w.advance(DURATION);
	await drive(w, host, 3);
	expect(await w.states()).toContain("superseded");
	expect(w.traffic.percents(STAGING)).toEqual([5, 0]);
});

it("leaves restoration to the next owner if the lease is lost during the provider status read", async () => {
	const w = await world();
	w.grants.approved = true;
	const first = w.boot();
	await first.trial.seek(w.ctx);
	await drive(w, first, 2);
	w.advance(DURATION);
	expect(await first.trial.guard(w.ctx)).toBe("restoring");
	vi.spyOn(w.traffic, "status").mockImplementationOnce(async () => {
		first.host.leased = false;
		return null;
	});
	expect(await first.trial.guard(w.ctx)).toBe("no-lease");
	expect(w.traffic.percents(STAGING)).toEqual([5, 0]);
	expect(await w.boot().trial.guard(w.ctx)).toBe("restored");
	expect(w.traffic.percents(STAGING)).toEqual([5, 0, 5]);
});

it("does not restore traffic after another host rolls back during the provider status read", async () => {
	const w = await world();
	w.grants.approved = true;
	const first = w.boot();
	await first.trial.seek(w.ctx);
	await drive(w, first, 2);
	w.advance(DURATION);
	expect(await first.trial.guard(w.ctx)).toBe("restoring");
	const { orchestrator } = w.boot();
	const reached = Promise.withResolvers<void>();
	const provider = Promise.withResolvers<null>();
	vi.spyOn(w.traffic, "status").mockImplementationOnce(() => {
		reached.resolve();
		return provider.promise;
	});
	const restoring = first.trial.guard(w.ctx);
	await reached.promise;
	await orchestrator.rollback(
		{ rolloutId: w.rolloutId, reason: "operator abort" },
		w.ctx,
	);
	w.advance(CANARY_TRIAL_SETTLE_MS);
	await orchestrator.tick(w.ctx);
	expect(await orchestrator.get(w.rolloutId)).toMatchObject({
		status: "rolled-back",
	});
	provider.resolve(null);
	expect(await restoring).toBe("superseded");
	expect(w.traffic.percents(STAGING)).toEqual([5, 0]);
});

it("finishes an in-flight restore before a rollback removes the candidate again", async () => {
	const w = await world();
	w.grants.approved = true;
	const host = w.boot();
	await host.trial.seek(w.ctx);
	await drive(w, host, 1);
	w.advance(DURATION);
	await host.trial.guard(w.ctx);
	const shift = w.traffic.shift.bind(w.traffic);
	const provider = Promise.withResolvers<void>();
	const reached = Promise.withResolvers<void>();
	w.traffic.shift = async (input) => {
		if (input.plan.planId.endsWith(":p5")) {
			reached.resolve();
			await provider.promise;
		}
		return shift(input);
	};
	const restoring = host.trial.guard(w.ctx);
	await reached.promise;
	const aborting = host.orchestrator.rollback(
		{ rolloutId: w.rolloutId, reason: "operator abort" },
		w.ctx,
	);
	provider.resolve();
	await Promise.all([restoring, aborting]);
	await host.orchestrator.tick(w.ctx);
	expect(w.traffic.percents(STAGING)).toEqual([5, 0, 5, 0]);
	expect(w.traffic.active.get(STAGING)).toMatch(/:p0$/);
	expect(await host.orchestrator.get(w.rolloutId)).toMatchObject({
		status: "rolled-back",
	});
});

it("sends the restore even when the reduction has not landed", async () => {
	const w = await world();
	w.grants.approved = true;
	const host = w.boot();
	w.traffic.stuck.add(STAGING);
	await host.trial.seek(w.ctx);
	await drive(w, host, 1);
	w.traffic.stuck.clear();
	w.advance(DURATION);
	await drive(w, host, 3);
	expect(w.traffic.percents(STAGING)).toEqual([5, 0, 5]);
	expect(w.traffic.active.get(STAGING)).toBe(w.traffic.shifts.at(-1)?.planId);
});

it("tries a refused restore again within the settle time", async () => {
	const w = await world();
	w.grants.approved = true;
	const host = w.boot();
	await host.trial.seek(w.ctx);
	await drive(w, host, 2);
	w.traffic.refuse.add(STAGING);
	w.advance(DURATION);
	await drive(w, host, 2);
	w.traffic.refuse.clear();
	await drive(w, host, 3);
	expect((await w.states()).at(-1)).toBe("completed");
	expect(w.traffic.active.get(STAGING)).toMatch(/:p5$/);
});

it("keeps its journal readable when the clock steps back", async () => {
	const w = await world();
	w.grants.approved = true;
	const host = w.boot();
	await host.trial.seek(w.ctx);
	w.advance(-5000);
	await host.trial.guard(w.ctx);
	expect(await w.journaled()).toEqual([{ state: "reduced", verified: false }]);
});

it("journals nothing for a grant it could not read back", async () => {
	const w = await world();
	w.grants.approved = true;
	w.grants.change = { id: "not a reference" };
	await expect(w.boot().trial.seek(w.ctx)).rejects.toThrow(/not valid/);
	expect(await w.journaled()).toEqual([]);
	expect(w.traffic.percents(STAGING)).toEqual([5]);
});

it("voids an abandoned attempt so that its reduction can no longer start", async () => {
	const w = await world();
	w.grants.approved = true;
	const first = w.boot();
	const { reduce } = first.orchestrator.trials;
	const resume = Promise.withResolvers<void>();
	const reserved = Promise.withResolvers<void>();
	Object.assign(first.orchestrator.trials, {
		reduce: async (...args: Parameters<typeof reduce>) => {
			reserved.resolve();
			await resume.promise;
			return reduce(...args);
		},
	});
	const seeking = first.trial.seek(w.ctx);
	await reserved.promise;
	expect(await first.trial.guard(w.ctx)).toBe("reserved");
	expect(await w.boot().trial.guard(w.ctx)).toBe("abandoned");
	resume.resolve();
	await seeking;
	expect(w.traffic.percents(STAGING)).toEqual([5]);
	expect(await w.journaled()).toEqual([
		{ state: "abandoned", verified: false },
	]);
});

it("measures nothing after it lost the lease", async () => {
	const w = await world();
	w.grants.approved = true;
	const host = w.boot();
	await host.trial.seek(w.ctx);
	await host.trial.guard(w.ctx);
	host.host.leased = false;
	w.advance(1000);
	await host.trial.confirm(w.ctx);
	expect(await w.journaled()).toEqual([{ state: "reduced", verified: false }]);
});

it("rolls the rollout back when a trial cannot be restored", async () => {
	const w = await world();
	w.grants.approved = true;
	const host = w.boot();
	await host.trial.seek(w.ctx);
	w.traffic.refuse.add(STAGING);
	w.advance(DURATION);
	await drive(w, host, 2);
	w.advance(CANARY_TRIAL_SETTLE_MS);
	await drive(w, host, 2);
	expect(await w.states()).toContain("escalated");
	w.traffic.refuse.clear();
	w.advance(3_600_000);
	await host.orchestrator.tick(w.ctx);
	w.advance(CANARY_TRIAL_SETTLE_MS);
	await host.orchestrator.tick(w.ctx);
	expect(await host.orchestrator.get(w.rolloutId)).toMatchObject({
		status: "rolled-back",
		percent: 0,
	});
});

it("closes a restored trial when its rollout rolls back before the split is measured again", async () => {
	const w = await world();
	w.grants.approved = true;
	const host = w.boot();
	await host.trial.seek(w.ctx);
	await drive(w, host, 2);
	w.advance(DURATION);
	await host.trial.guard(w.ctx);
	await host.trial.guard(w.ctx);
	expect(await w.journaled()).toEqual([{ state: "restored", verified: true }]);
	await host.orchestrator.rollback(
		{ rolloutId: w.rolloutId, reason: "verification failed" },
		w.ctx,
	);
	await host.trial.guard(w.ctx);
	expect(await w.journaled()).toEqual([
		{ state: "superseded", verified: true },
	]);
});

it("gives a host that takes over late the full settle time to restore", async () => {
	const w = await world();
	w.grants.approved = true;
	const first = w.boot();
	await first.trial.seek(w.ctx);
	await drive(w, first, 2);
	w.advance(DURATION + 2 * CANARY_TRIAL_SETTLE_MS);
	const next = w.boot();
	w.traffic.refuse.add(STAGING);
	await drive(w, next, 2);
	w.traffic.refuse.clear();
	await drive(w, next, 3);
	expect(await w.journaled()).toEqual([{ state: "completed", verified: true }]);
});

it("lets a rollback through when the provider never answers the restore", async () => {
	const w = await world();
	w.grants.approved = true;
	const host = w.boot();
	await host.trial.seek(w.ctx);
	await drive(w, host, 2);
	w.advance(DURATION);
	await host.trial.guard(w.ctx);
	const limit = vi
		.spyOn(AbortSignal, "timeout")
		.mockImplementation(() => AbortSignal.abort());
	const hang = () => new Promise<never>(() => undefined);
	const { shift, status } = w.traffic;
	Object.assign(w.traffic, { shift: hang, status: hang });
	expect(await host.trial.guard(w.ctx)).toBe("restoring");
	limit.mockRestore();
	Object.assign(w.traffic, { shift, status });
	await host.orchestrator.rollback(
		{ rolloutId: w.rolloutId, reason: "operator abort" },
		w.ctx,
	);
	w.advance(CANARY_TRIAL_SETTLE_MS);
	await host.orchestrator.tick(w.ctx);
	expect(await host.orchestrator.get(w.rolloutId)).toMatchObject({
		status: "rolled-back",
	});
});

it("removes the candidate again when a restore lands after the rollback began", async () => {
	const w = await world();
	w.grants.approved = true;
	const host = w.boot();
	await host.trial.seek(w.ctx);
	await drive(w, host, 2);
	w.advance(DURATION);
	await host.trial.guard(w.ctx);
	w.traffic.stuck.add(STAGING);
	await host.trial.guard(w.ctx);
	w.traffic.stuck.clear();
	await host.orchestrator.rollback(
		{ rolloutId: w.rolloutId, reason: "operator abort" },
		w.ctx,
	);
	expect(w.traffic.percents(STAGING)).toEqual([5, 0, 5]);
	w.traffic.active.set(STAGING, w.traffic.shifts.at(-1)?.planId ?? "");
	await host.orchestrator.tick(w.ctx);
	expect(w.traffic.percents(STAGING)).toEqual([5, 0, 5, 0]);
	expect(w.traffic.active.get(STAGING)).toMatch(/:p0$/);
});

it("finds its rollout past another ledger it cannot read", async () => {
	const w = await world();
	const other = `rollout-${"0".repeat(32)}`;
	const [lowered] = await Array.fromAsync(
		w.store.read(ROLLOUT_LEDGER.stream(w.rolloutId)),
	);
	if (!lowered) throw new Error("missing ledger");
	for (const [expectedSeq, type, data] of [
		[0, lowered.type, lowered.data],
		[1, "rollout.FromTheFuture", {}],
	] as const)
		await w.store.append(ROLLOUT_LEDGER.stream(other), [{ type, data }], {
			expectedSeq,
			actor: OPERATOR,
			tenant: TENANT,
		});
	const { trials } = w.boot().orchestrator;
	expect(await trials.outcome(other as RolloutId, "x").catch(String)).toMatch(
		/Unsupported|FromTheFuture/,
	);
	expect(await trials.target(STAGING, DURATION)).toMatchObject({
		plan: { rolloutId: w.rolloutId },
	});
});

it("restores by elapsed time when the clock steps back during the hold", async () => {
	const w = await world();
	w.grants.approved = true;
	let elapsedMs = 0;
	const { trial } = w.boot(w.store, {}, () => elapsedMs);
	await trial.seek(w.ctx);
	await trial.guard(w.ctx);
	w.advance(-1_800_000);
	elapsedMs = DURATION - 1;
	expect(await trial.guard(w.ctx)).toBe("reduced");
	elapsedMs = DURATION;
	await trial.guard(w.ctx);
	expect(await trial.guard(w.ctx)).toBe("restored");
	expect(w.traffic.percents(STAGING)).toEqual([5, 0, 5]);
});

it("does not count a verdict from the hold and verifies the restored split again", async () => {
	const w = await world();
	w.grants.approved = true;
	const host = w.boot();
	await host.trial.seek(w.ctx);
	await drive(w, host, 2);
	const [during] = w.verification.started;
	if (!during) throw new Error("no verification");
	w.verification.complete(during.id, STAGING, FRESH, VerificationVerdict.PASS);
	w.advance(DURATION);
	await drive(w, host, 3);
	await host.orchestrator.tick(w.ctx);
	expect(w.verification.started).toHaveLength(2);
	expect(w.traffic.percents(STAGING)).toEqual([5, 0, 5]);
});

it("writes nothing to a rollout that already rolls back when it voids an attempt", async () => {
	const w = await world();
	const { orchestrator } = w.boot();
	await orchestrator.rollback(
		{ rolloutId: w.rolloutId, reason: "operator abort" },
		w.ctx,
	);
	const length = async () =>
		(await Array.fromAsync(w.store.read(ROLLOUT_LEDGER.stream(w.rolloutId))))
			.length;
	const before = await length();
	const receipt = "e".repeat(64);
	expect(
		await orchestrator.trials.void({ rolloutId: w.rolloutId, receipt }, w.ctx),
	).toBe("voided");
	expect(await length()).toBe(before);
});

it("sends the rollback's own shift when a restore replaces the 0% plan first", async () => {
	const w = await world();
	w.grants.approved = true;
	const host = w.boot();
	await host.trial.seek(w.ctx);
	await drive(w, host, 2);
	w.advance(DURATION);
	await host.trial.guard(w.ctx);
	w.traffic.stuck.add(STAGING);
	await host.trial.guard(w.ctx);
	w.traffic.stuck.clear();
	const restore = w.traffic.shifts.at(-1)?.planId ?? "";
	await host.orchestrator.rollback(
		{ rolloutId: w.rolloutId, reason: "operator abort" },
		w.ctx,
	);
	w.advance(CANARY_TRIAL_SETTLE_MS);
	const status = w.traffic.status.bind(w.traffic);
	let reads = 0;
	w.traffic.status = async (...args) => {
		const seen = await status(...args);
		reads += 1;
		if (reads === 1) w.traffic.active.set(STAGING, restore);
		return seen;
	};
	await host.orchestrator.tick(w.ctx);
	expect(w.traffic.percents(STAGING)).toEqual([5, 0, 5, 0]);
	expect(await host.orchestrator.get(w.rolloutId)).toMatchObject({
		status: "rolled-back",
	});
});

it("does not wait forever for a provider that never answers a rollback", async () => {
	const w = await world();
	const { orchestrator } = w.boot();
	const limit = vi
		.spyOn(AbortSignal, "timeout")
		.mockImplementation(() => AbortSignal.abort());
	w.traffic.shift = () => new Promise<never>(() => undefined);
	await orchestrator.rollback(
		{ rolloutId: w.rolloutId, reason: "operator abort" },
		w.ctx,
	);
	limit.mockRestore();
	expect(await orchestrator.get(w.rolloutId)).toMatchObject({
		status: "halted",
	});
});
