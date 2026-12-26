import { statSync } from "node:fs";
import { compareInstants, instant } from "@hobo/core/order";
import {
	createMemoryNodeSqliteDriver,
	createNodeSqliteDriver,
	SqliteJournal,
} from "@hobo/data-eventstore-sqlite";
import type { LoadClock } from "../../../../../../test/setup/load/clock.js";
import { stageBounds } from "../../../../../../test/setup/load/stages.js";
import type {
	AgentCapacity,
	AgentRoute,
	AgentTask,
} from "../../src/_generated/cue/data_models/types.js";
import {
	budgetedAgentReasoning,
	createAgentBudget,
} from "../../src/agent-budget.js";
import {
	advanceAgentCheckpoint,
	initialAgentCheckpoint,
} from "../../src/agent-checkpoint.js";
import {
	type AgentDispatchPorts,
	type AgentWork,
	createAgentDispatch,
} from "../../src/agent-dispatch.js";
import { createSimulatedProvider } from "./provider.js";
import { createLoadLedger, type JobRecord } from "./report.js";
import {
	type Arrival,
	faultWindows,
	type LoadPlan,
	MICROS_PER_TOKEN,
	planArrivals,
	TENANT_NAMES,
	TENANTS,
	type TenantName,
	TIMEOUT_MS,
	TOKEN_ESTIMATE,
	tokenCeiling,
	UNLIMITED,
} from "./workload.js";

const QUEUE_LIMIT = 32;
const OWNER_LIMIT = 24;
const LEASE_MS = 90_000;
const RETRY_MS = 1_000;
const MAX_ATTEMPTS = 3;
const DEADLINE_MS = 180_000;
const POLL_MS = 250;
const CHECK_MS = 1_000;
const SLOW_APPEND_MS = 25;
const DRAIN_MS = 240_000;
const DIGEST = "b".repeat(64);
const REVISION = "a".repeat(40);

const RESERVATION_REFUSALS = [
	"agent budget exhausted",
	"agent budget denied",
	"provider cooling down",
	"provider quota exhausted",
];
const PROVIDER_FAILURES = ["provider rate limited", "inference timed out"];

class StoreUnavailable extends Error {}

type Claimed = NonNullable<
	Awaited<ReturnType<ReturnType<typeof createAgentDispatch>["claim"]>>
>;

function workFor({ arrival, deadline }: JobRecord, now: number): AgentWork {
	return {
		task: {
			tenant: arrival.tenant,
			owner: arrival.owner,
			principal: "agent",
			role: "review",
			version: "v1",
			revision: REVISION,
			context: DIGEST,
			policy: "p1",
			maxAttempts: MAX_ATTEMPTS,
			maxTokens: MAX_ATTEMPTS * TOKEN_ESTIMATE,
			target: "org/repo",
			trigger: arrival.id,
			deadline,
		},
		route: routeOf(arrival.tenant),
		lane: "shared",
		priority: arrival.urgent ? "urgent" : "normal",
		trigger: "event",
		availableAt: now,
	};
}

function routeOf(tenant: TenantName): AgentRoute {
	return { provider: TENANTS[tenant].provider, billing: "metered" };
}

function completedCheckpoint(task: AgentTask) {
	let head = initialAgentCheckpoint(task);
	for (const state of [
		"authorizing",
		"ready",
		"running",
		"proposed",
		"completed",
	] as const)
		head = advanceAgentCheckpoint(head, head, state, DIGEST);
	return head;
}

export async function simulateAgentLoad(
	plan: LoadPlan,
	clock: LoadClock,
	databasePath?: string,
) {
	const arrivals = planArrivals(plan);
	const epoch = clock.now();
	const relative = faultWindows(plan);
	const faults = relative && {
		providerThrottled: absolute(relative.providerThrottled),
		storeSlow: absolute(relative.storeSlow),
		storeDown: absolute(relative.storeDown),
	};
	function absolute({ from, until }: { from: number; until: number }) {
		return { from: epoch + from, until: epoch + until };
	}
	const bounds = stageBounds(plan.stages);
	const endsAt = epoch + (bounds.at(-1)?.until ?? 0);
	const ledger = createLoadLedger(plan);
	const journal = new SqliteJournal(
		databasePath === undefined
			? createMemoryNodeSqliteDriver()
			: createNodeSqliteDriver({ path: databasePath }),
		{ clock: { now: () => new Date(clock.now()).toISOString() } },
	);
	const store: AgentDispatchPorts["store"] = {
		read: (stream, from) => journal.read(stream, from),
		async append(stream, events, options) {
			const now = clock.now();
			if (
				faults &&
				now >= faults.storeDown.from &&
				now < faults.storeDown.until
			)
				throw new StoreUnavailable("journal rejects appends");
			if (
				faults &&
				now >= faults.storeSlow.from &&
				now < faults.storeSlow.until
			)
				await ledger.excluded(() => clock.wait(SLOW_APPEND_MS));
			return journal.append(stream, events, options);
		},
	};
	function journalBytes() {
		if (databasePath === undefined) return 0;
		return ["", "-wal", "-shm"].reduce(
			(sum, suffix) =>
				sum +
				(statSync(databasePath + suffix, { throwIfNoEntry: false })?.size ?? 0),
			0,
		);
	}

	const outstanding = new Map<string, JobRecord>();
	const finished = new Set<string>();
	const active = new Set<string>();
	const cooling = new Map<string, number>();
	const observedCooling = new Map<string, number>();
	const exhausted = new Set<TenantName>();
	function recordOf(task: Readonly<AgentTask>) {
		const record = outstanding.get(task.trigger);
		if (!record) throw new Error("inference for a job that is not outstanding");
		return record;
	}
	const provider = createSimulatedProvider(
		plan,
		clock,
		faults?.providerThrottled,
		(task) => recordOf(task).arrival,
	);
	const estimate: AgentCapacity = {
		attempts: 1,
		tokens: TOKEN_ESTIMATE,
		contextBytes: 0,
		toolCalls: 0,
		durationMs: TIMEOUT_MS,
		spendMicros: TOKEN_ESTIMATE * MICROS_PER_TOKEN,
		concurrent: 1,
	};
	const budget = createAgentBudget({
		nowMs: clock.now,
		permit: () => true,
		limit(scope, task) {
			const tenant = TENANT_NAMES.find((name) => name === task.tenant);
			const tokens =
				tenant && scope === "tenant" ? tokenCeiling(plan, tenant) : UNLIMITED;
			return {
				attempts: UNLIMITED,
				tokens,
				contextBytes: UNLIMITED,
				toolCalls: UNLIMITED,
				durationMs: Number.MAX_SAFE_INTEGER,
				spendMicros: tokens * MICROS_PER_TOKEN,
				concurrent: plan.slots,
			};
		},
	});

	const mailbox: (() => Promise<void> | void)[] = [];
	function post(run: () => Promise<void> | void) {
		mailbox.push(run);
		clock.wake();
	}
	const never = new AbortController().signal;
	const lanes = TENANT_NAMES.map((tenant) => {
		const route = routeOf(tenant);
		const idle = Array.from(
			{ length: Math.max(1, Math.floor(plan.slots * TENANTS[tenant].workers)) },
			(_, index) => `${tenant}/${index}`,
		);
		return {
			tenant,
			idle,
			hot: false,
			queue: createAgentDispatch({
				store,
				authority: { tenant, actor: { id: "load", kind: "service" } },
				limit: QUEUE_LIMIT,
				perOwner: OWNER_LIMIT,
				leaseMs: LEASE_MS,
				retryMs: RETRY_MS,
				nowMs: clock.now,
				authorize: (work) => work.task.tenant === tenant,
				enrollment: (worker) => ({
					worker,
					tenant,
					owners: ["monorepo", "developers", "alerts"],
					lane: "shared",
					role: "review",
					version: "v1",
					target: "org/repo",
					route,
					capacity: 1,
					ready: true,
					validUntil: endsAt + DRAIN_MS + LEASE_MS,
					generation: "g1",
				}),
				providerReady: ({ provider: name }) =>
					clock.now() >= (cooling.get(name) ?? 0),
				checkpoint: async (task) =>
					finished.has(task.trigger)
						? completedCheckpoint(task)
						: initialAgentCheckpoint(task),
			}),
			reason: budgetedAgentReasoning({
				budget,
				route,
				estimate: () => estimate,
				infer: provider.infer,
			}),
		};
	});
	type LoadLane = (typeof lanes)[number];
	function laneOf(tenant: TenantName) {
		const lane = lanes.find((candidate) => candidate.tenant === tenant);
		if (!lane) throw new Error(`no lane for ${tenant}`);
		return lane;
	}

	let inFlight = 0;
	let settling = 0;
	let turn = 0;
	let storeRetryAt = 0;
	async function submit(arrival: Arrival) {
		const record = ledger.offer(
			arrival,
			epoch + arrival.at,
			clock.now(),
			clock.now() + DEADLINE_MS,
		);
		if (exhausted.has(arrival.tenant)) return ledger.refuse(record, "budget");
		const lane = laneOf(arrival.tenant);
		outstanding.set(arrival.id, record);
		try {
			await ledger.timed(
				() => "submit",
				() => lane.queue.submit(workFor(record, clock.now())),
			);
			lane.hot = true;
		} catch (error) {
			outstanding.delete(arrival.id);
			if (error instanceof StoreUnavailable) ledger.refuse(record, "store");
			else if (error instanceof Error && error.message === "agent queue full")
				ledger.refuse(record, "queue");
			else throw error;
		}
	}
	async function settle(lane: LoadLane, claimed: Claimed, failure?: string) {
		const { work, delivery } = claimed;
		const record = recordOf(work.task);
		const retryable =
			failure !== undefined &&
			failure !== "agent budget exhausted" &&
			delivery.epoch < MAX_ATTEMPTS;
		const outcome =
			failure === undefined ? "complete" : retryable ? "retry" : "failed";
		try {
			await ledger.timed(
				() => "settle",
				() => lane.queue.settle(delivery, outcome),
			);
		} catch (error) {
			const held =
				error instanceof StoreUnavailable ||
				(error instanceof Error && error.message === "dispatch fenced");
			if (!held) throw error;
			if (clock.now() + RETRY_MS < delivery.leaseUntil) {
				ledger.counters.heldSettlements++;
				clock.after(RETRY_MS, () => post(() => settle(lane, claimed, failure)));
				return;
			}
			ledger.counters.abandonedSettlements++;
		}
		settling--;
		active.delete(work.task.trigger);
		lane.idle.push(delivery.worker);
		lane.hot = true;
		if (outcome === "retry") return;
		outstanding.delete(work.task.trigger);
		ledger.close(
			record,
			outcome === "complete" ? "completed" : "failed",
			clock.now(),
			provider.elapsedMs(record.arrival.id),
		);
	}
	function start(lane: LoadLane, claimed: Claimed) {
		const { work } = claimed;
		const evidence = {
			tenant: work.task.tenant,
			target: work.task.target,
			revision: work.task.revision,
			digest: DIGEST,
			source: "load",
			capturedAt: clock.now(),
		};
		inFlight++;
		ledger.counters.attempts++;
		function done(failure?: string) {
			inFlight--;
			settling++;
			if (failure === undefined) finished.add(work.task.trigger);
			else if (RESERVATION_REFUSALS.includes(failure))
				ledger.counters.refusedAtReservation++;
			else if (!PROVIDER_FAILURES.includes(failure))
				throw new Error(`unexpected inference failure: ${failure}`);
			if (failure !== undefined) ledger.failure(failure);
			if (failure === "provider rate limited" && faults)
				observedCooling.set(
					work.route.provider,
					faults.providerThrottled.until + 1_000,
				);
			if (failure === "agent budget exhausted") exhausted.add(lane.tenant);
			return settle(lane, claimed, failure);
		}
		lane.reason(work.task, evidence, never).then(
			() => post(() => done()),
			(error) =>
				post(() => done(error instanceof Error ? error.message : "unknown")),
		);
	}
	async function claimNext(lane: LoadLane) {
		const worker = lane.idle.pop();
		if (!worker) return false;
		let claimed: Claimed | undefined;
		try {
			claimed = await ledger.timed(
				(result) => (result ? "claim" : "emptyClaim"),
				() => lane.queue.claim(worker),
			);
		} catch (error) {
			if (error instanceof StoreUnavailable)
				storeRetryAt = clock.now() + POLL_MS;
			else if (
				error instanceof Error &&
				(error.message === "dispatch expired" ||
					error.message === "dispatch fenced")
			)
				ledger.counters.lostClaims++;
			else throw error;
		}
		if (!claimed) {
			lane.idle.push(worker);
			lane.hot = false;
			return false;
		}
		active.add(claimed.work.task.trigger);
		ledger.claim(recordOf(claimed.work.task), clock.now());
		start(lane, claimed);
		return true;
	}
	async function dispatch() {
		let misses = 0;
		while (
			inFlight < plan.slots &&
			misses < lanes.length &&
			clock.now() >= storeRetryAt
		) {
			const lane = lanes[turn++ % lanes.length];
			if (!lane) break;
			misses = lane.hot && (await claimNext(lane)) ? 0 : misses + 1;
		}
		ledger.backlog(clock.now() - epoch, outstanding.size - inFlight - settling);
	}

	function expireWaiting() {
		const now = clock.now();
		const current = instant(now);
		for (const [id, record] of outstanding) {
			if (
				active.has(id) ||
				compareInstants(current, instant(record.deadline)) < 0
			)
				continue;
			outstanding.delete(id);
			ledger.close(record, "expired", now, provider.elapsedMs(id));
		}
	}
	let nextArrival = 0;
	function scheduleArrivals() {
		const elapsed = clock.now() - epoch;
		for (
			let arrival = arrivals[nextArrival];
			arrival && arrival.at <= elapsed;
			arrival = arrivals[++nextArrival]
		) {
			const due = arrival;
			post(() => submit(due));
		}
		const following = arrivals[nextArrival];
		if (following) clock.after(following.at - elapsed, scheduleArrivals);
	}
	function poll() {
		post(() => {
			for (const [name, until] of observedCooling) cooling.set(name, until);
			for (const lane of lanes) lane.hot = true;
			expireWaiting();
		});
		clock.after(POLL_MS, poll);
	}
	function check(due: number) {
		ledger.check(clock.now() - due);
		const next = due + CHECK_MS;
		if (next <= endsAt) clock.after(next - clock.now(), () => check(next));
	}
	scheduleArrivals();
	poll();
	clock.after(CHECK_MS, () => check(epoch + CHECK_MS));
	function endStage(stage: number) {
		ledger.endStage(
			stage,
			journalBytes(),
			outstanding.size - inFlight - settling,
		);
	}
	for (const [stage, { until }] of bounds.entries())
		clock.after(epoch + until - clock.now(), () => endStage(stage));

	try {
		while (
			clock.now() < endsAt + DRAIN_MS &&
			(clock.now() <= endsAt ||
				mailbox.length > 0 ||
				inFlight + settling > 0 ||
				outstanding.size > 0)
		) {
			const run = mailbox.shift();
			if (!run) {
				await clock.advance();
				continue;
			}
			await run();
			await dispatch();
			await clock.turn();
		}
		if (!ledger.ended(bounds.length - 1)) endStage(bounds.length - 1);
		for (const lane of lanes)
			ledger.counters.deadLetters += (await lane.queue.deadLetters()).length;
		return ledger.report({
			provider,
			ceilings: {
				busy: tokenCeiling(plan, "busy"),
				steady: tokenCeiling(plan, "steady"),
				quiet: tokenCeiling(plan, "quiet"),
				capped: tokenCeiling(plan, "capped"),
			},
			epoch,
			unfinished: outstanding.size,
			faults: relative,
			journalBytes: journalBytes(),
		});
	} finally {
		clock.dispose();
		journal.close();
	}
}
