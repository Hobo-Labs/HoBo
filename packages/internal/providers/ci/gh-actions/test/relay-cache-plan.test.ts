import type {
	PlanAdmissionDecision,
	PlanAdmissionRequest,
	UsageEvent,
} from "@hobo/core";
import { expect, it } from "vitest";
import {
	type RelayDiscoveryPort,
	rebuildLease,
	relayLeaseId,
} from "../src/relay-cache/index.js";
import { RELAY_PHANTOM_ENTRY_GRACE_MS } from "../src/relay-cache/records.js";
import {
	configuration,
	foreignJob,
	job,
	LATER,
	NOW,
	openRelayCache,
	twoAccounts,
} from "./relay-cache-fixtures.js";

const [account] = configuration().accounts;
if (!account) throw new Error("fixture account");
const RESERVED_SECONDS = 35 * 60;
const leaseId = (jobId: number, generation = 0) =>
	relayLeaseId({ repositoryId: 101, jobId, runAttempt: 1 }, generation);
type Relay = ReturnType<typeof planned>;

function planned(limitSeconds: number) {
	const held = new Map<string, number>();
	const usage = new Map<string, UsageEvent>();
	const diagnostics: string[] = [];
	const announced: string[] = [];
	const outage = { active: false };
	const limit = { seconds: limitSeconds };
	const afterAdmit = { run: async (_verdict: "allow" | "deny") => {} };
	const available = () => {
		if (outage.active) throw new Error("billing store unavailable");
	};
	const decide = async (
		request: PlanAdmissionRequest,
	): Promise<PlanAdmissionDecision> => {
		available();
		const allowed = {
			verdict: "allow",
			planId: "fixture",
			planRevision: 1,
		} as const;
		if (held.has(request.admissionKey))
			return { ...allowed, admission: "existing" };
		if (usage.has(request.admissionKey))
			throw Object.assign(new Error("already metered"), {
				code: "admission-released",
			});
		const wanted = request.usage.reduce((sum, item) => sum + item.quantity, 0);
		const drawn = [
			...held.values(),
			...[...usage.values()].map((event) => event.quantity),
		].reduce((sum, quantity) => sum + quantity, 0);
		if (drawn + wanted > limit.seconds)
			return {
				verdict: "deny",
				code: "plan.limit-exceeded",
				reason: "compute limit reached",
			};
		held.set(request.admissionKey, wanted);
		return { ...allowed, admission: "created" };
	};
	const admit = async (request: PlanAdmissionRequest) => {
		const decision = await decide(request);
		await afterAdmit.run(decision.verdict);
		return decision;
	};
	const harness = openRelayCache(configuration(), {
		onDiagnostic: (event) => diagnostics.push(event),
		onLeaseReserved: ({ lease }) => void announced.push(lease.id),
		plan: {
			admission: {
				admit,
				async release({ admissionKey }) {
					available();
					return held.delete(admissionKey);
				},
			},
			metering: {
				sinkId: "memory",
				emit(event) {
					available();
					usage.set(event.usageKey, event);
				},
			},
		},
	});
	return {
		...harness,
		held,
		usage,
		diagnostics,
		announced,
		outage,
		limit,
		afterAdmit,
	};
}

async function finish(
	{ store }: ReturnType<typeof planned>,
	jobId: number,
	minutes: number,
) {
	const settled = await store.settle(leaseId(jobId), 0, minutes, LATER);
	expect(settled?.state).toBe("completed");
}

it("meters a settled job's billed minutes to its account and frees the rest", async () => {
	const relay = planned(RESERVED_SECONDS);
	await relay.store.reserve(account, job(1), NOW);
	expect([...relay.held.values()]).toEqual([RESERVED_SECONDS]);
	await finish(relay, 1, 2);
	expect([...relay.usage.values()]).toMatchObject([
		{
			tenantId: "hobo-labs",
			usageKey: `ci:${leaseId(1)}`,
			eventType: "run.compute",
			resource: "box-isolated",
			quantity: 120,
			timestamp: LATER,
			attribution: { run: leaseId(1) },
		},
	]);
	expect(relay.held.size).toBe(0);
});

it("leaves a job queued while its account's plan is full, then runs it", async () => {
	const relay = planned(RESERVED_SECONDS);
	await relay.store.queue(job(2), NOW);
	const first = await relay.store.reserve(account, job(1), NOW);
	expect(await relay.store.reserve(account, job(2), NOW)).toBeUndefined();
	expect(relay.diagnostics).toEqual(["hobo_ci_relay_plan_denied"]);
	expect((await relay.store.pendingJobs()).map(({ id }) => id)).toEqual([2]);
	expect((await relay.store.activeLeases()).map(({ id }) => id)).toEqual([
		first?.id,
	]);
	expect(relay.announced).toEqual([first?.id]);
	await relay.store.withdrawQueuedJob(job(1), LATER);
	expect(relay.usage.size).toBe(0);
	expect(await relay.store.reserve(account, job(2), LATER)).toMatchObject({
		id: leaseId(2),
		state: "reserved",
	});
});

it("meters a job settled during a billing outage once billing answers", async () => {
	const relay = planned(RESERVED_SECONDS);
	await relay.store.reserve(account, job(1), NOW);
	relay.outage.active = true;
	await finish(relay, 1, 3);
	await relay.peer().activeLeases();
	expect(relay.usage.size).toBe(0);
	expect(relay.diagnostics).toContain("hobo_ci_relay_metering_failed");
	relay.outage.active = false;
	await relay.peer().activeLeases();
	await relay.peer().activeLeases();
	expect([...relay.usage.values()].map(({ quantity }) => quantity)).toEqual([
		180,
	]);
	expect(relay.held.size).toBe(0);
});

it("leaves a job queued while billing cannot answer", async () => {
	const relay = planned(RESERVED_SECONDS);
	await relay.store.queue(job(1), NOW);
	relay.outage.active = true;
	expect(await relay.store.reserve(account, job(1), NOW)).toBeUndefined();
	expect(relay.store.planRefused(job(1))).toBe(true);
	expect(relay.diagnostics).toEqual(["hobo_ci_relay_plan_unavailable"]);
	expect((await relay.store.pendingJobs()).map(({ id }) => id)).toEqual([1]);
	relay.outage.active = false;
	expect(await relay.store.reserve(account, job(1), NOW)).toMatchObject({
		state: "reserved",
	});
	expect(relay.store.planRefused(job(1))).toBe(false);
});

it("starts another account's job when one account's plan cannot answer", async () => {
	const config = twoAccounts();
	const { store } = openRelayCache(config, {
		plan: {
			admission: {
				async admit({ tenantId }) {
					if (tenantId === "hobo-labs") throw new Error("plan unavailable");
					return {
						verdict: "allow",
						planId: "fixture",
						planRevision: 1,
						admission: "created",
					};
				},
				release: async () => true,
			},
			metering: { sinkId: "memory", emit() {} },
		},
	});
	for (const [index, demand] of [job(1), foreignJob(2)].entries()) {
		const owner = config.accounts[index];
		if (!owner) throw new Error("fixture account");
		await store.queue(demand, NOW);
		await store.reserve(owner, demand, NOW);
	}
	expect((await store.activeLeases()).map(({ jobId }) => jobId)).toEqual([2]);
	expect((await store.pendingJobs()).map(({ id }) => id)).toEqual([1]);
});

it("keeps the winner in flight when a racing reserver was refused", async () => {
	const relay = planned(0);
	const refused = Promise.withResolvers<void>();
	const admitted = Promise.withResolvers<void>();
	const written = Promise.withResolvers<void>();
	relay.afterAdmit.run = async (verdict) => {
		if (verdict === "deny") {
			refused.resolve();
			await admitted.promise;
			return;
		}
		admitted.resolve();
		await written.promise;
	};
	const loser = relay.store.reserve(account, job(1), NOW);
	await refused.promise;
	relay.limit.seconds = RESERVED_SECONDS;
	const winner = relay.peer().reserve(account, job(1), NOW);
	expect(await loser).toBeUndefined();
	written.resolve();
	expect(await winner).toMatchObject({ state: "reserved" });
	expect((await relay.store.activeLeases()).map(({ id }) => id)).toEqual([
		leaseId(1),
	]);
});

it("keeps a job's plan reservation when it restarts after a long outage", async () => {
	const relay = planned(RESERVED_SECONDS);
	relay.outage.active = true;
	await relay.store.reserve(account, job(1), NOW);
	relay.outage.active = false;
	relay.clock.advance(RELAY_PHANTOM_ENTRY_GRACE_MS + 1);
	relay.afterAdmit.run = async () => {
		relay.afterAdmit.run = async () => {};
		await relay.peer().activeLeases();
	};
	const at = new Date(relay.clock.now()).toISOString();
	expect(await relay.store.reserve(account, job(1), at)).toMatchObject({
		state: "reserved",
	});
	expect(relay.held.size).toBe(1);
	expect(await relay.store.activeLeases()).toHaveLength(1);
});

it("restarts a metered job under a new lease after the cache is lost", async () => {
	const relay = planned(2 * RESERVED_SECONDS);
	await relay.store.reserve(account, job(1), NOW);
	await relay.store.settle(leaseId(1), 0, 2, LATER, job(1));
	relay.flush();
	await relay.store.queue(job(1), LATER);
	expect(await relay.store.reserve(account, job(1), LATER)).toMatchObject({
		id: leaseId(1, 1),
		state: "reserved",
	});
	expect([...relay.held.keys()]).toEqual([`ci:${leaseId(1, 1)}`]);
});

const discovery = (status: string): RelayDiscoveryPort => ({
	job: async () => ({ status, runnerName: "", createdAt: NOW }),
	runner: async () => undefined,
	bridgeRun: async () => undefined,
	sandbox: async () => undefined,
});

it.each([
	[
		"a rebuild finds it finished",
		async (relay: Relay) => {
			await rebuildLease(relay.store, discovery("completed"), job(1), LATER);
		},
	],
	[
		"GitHub reports it finished",
		async (relay: Relay) => {
			const done = job(1, "completed");
			done.runnerName = `hobo-${leaseId(1)}`;
			await relay.store.observe(done, LATER);
		},
	],
])("frees a lost job's plan reservation when %s", async (_case, finishLost) => {
	const relay = planned(RESERVED_SECONDS);
	await relay.store.reserve(account, job(1), NOW);
	relay.flush();
	await finishLost(relay);
	expect(relay.held.size).toBe(0);
});

it("requeues unmet demand and retries metering once per pause during an outage", async () => {
	const relay = planned(4 * RESERVED_SECONDS);
	await relay.store.reserve(account, job(1), NOW);
	relay.outage.active = true;
	await relay.store.settle(leaseId(1), 0, 1, LATER, job(1));
	expect((await relay.store.pendingJobs()).map(({ id }) => id)).toEqual([1]);
	const failures = relay.diagnostics.length;
	await relay.store.activeLeases();
	expect(relay.diagnostics).toHaveLength(failures);
	relay.outage.active = false;
	relay.clock.advance(30_000);
	await relay.store.activeLeases();
	expect(relay.usage.size).toBe(1);
});

it("frees a plan reservation whose lease was never written", async () => {
	const relay = planned(RESERVED_SECONDS);
	const write = relay.state.putIfAbsent.bind(relay.state);
	relay.state.putIfAbsent = async (...input) => {
		if (relay.held.size > 0) throw new Error("cache lost");
		return write(...input);
	};
	await expect(relay.store.reserve(account, job(1), NOW)).rejects.toThrow(
		"cache lost",
	);
	expect(relay.held.size).toBe(1);
	relay.state.putIfAbsent = write;
	relay.clock.advance(RELAY_PHANTOM_ENTRY_GRACE_MS + 1);
	await relay.peer().activeLeases();
	expect(relay.held.size).toBe(0);
});
