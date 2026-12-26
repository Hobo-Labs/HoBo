import { clone } from "@bufbuild/protobuf";
import { type MeteredCiPlan, OfferSchema, settleCiPlan } from "@hobo/ci-core";
import type { CiPlanSettlement } from "@hobo/ci-core/plan-endpoint";
import type {
	PlanAdmissionDecision,
	PlanAdmissionRequest,
	UsageEvent,
} from "@hobo/core";
import { describe, expect, it } from "vitest";
import type { GithubJobTimes } from "../src/github.js";
import {
	githubRelayDiscovery,
	type RelayDiscoveryPort,
	type RelayGithubJobView,
	rebuildInflight,
	rebuildLease,
	relayCacheKeys,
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

function planned(limitSeconds: number, variant: "meter" | "settle" = "meter") {
	const held = new Map<string, number>();
	const usage = new Map<string, UsageEvent>();
	const diagnostics: string[] = [];
	const announced: string[] = [];
	const outage = { active: false, metering: false };
	const settled: CiPlanSettlement[] = [];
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
	const metered: MeteredCiPlan = {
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
				if (outage.metering) throw new Error("usage store unavailable");
				if (!usage.has(event.usageKey)) usage.set(event.usageKey, event);
			},
		},
	};
	const harness = openRelayCache(configuration(), {
		onDiagnostic: (event) => diagnostics.push(event),
		onLeaseReserved: ({ lease }) => void announced.push(lease.id),
		plan:
			variant === "meter"
				? metered
				: {
						admission: metered.admission,
						async settle(settlement) {
							settled.push(settlement);
							await settleCiPlan(metered, settlement);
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
		settled,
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

const RAN = {
	startedAt: "2026-11-02T12:00:05Z",
	completedAt: "2026-11-02T12:01:36Z",
};
const RAN_SECONDS = 91;
const runner = (id: string) => `hobo-${id}`;

const discovery = (
	view: Partial<RelayGithubJobView>,
	found: Partial<RelayDiscoveryPort> = {},
): RelayDiscoveryPort => ({
	job: async () => ({ status: "completed", createdAt: NOW, ...view }),
	runner: async () => undefined,
	bridgeRun: async () => undefined,
	sandbox: async () => undefined,
	...found,
});

type Ended = { runnerName: string; times?: GithubJobTimes };

function completed(jobId: number, runnerName: string) {
	const done = job(jobId, "completed");
	done.runnerName = runnerName;
	return done;
}

const endings = [
	[
		"a rebuild finds it finished",
		(relay: Relay, { runnerName, times }: Ended) =>
			rebuildLease(
				relay.store,
				{
					...discovery({}),
					job: githubRelayDiscovery(
						{
							request: async () =>
								Response.json({
									id: 1,
									run_id: 900,
									run_attempt: 1,
									status: "completed",
									labels: ["hobo"],
									runner_name: runnerName,
									started_at: times?.startedAt ?? null,
									completed_at: times?.completedAt ?? null,
								}),
						},
						{
							bridgeWorkflow: () => undefined,
							sandbox: async () => undefined,
						},
					).job,
				},
				job(1),
				LATER,
			),
	],
	[
		"GitHub reports it finished",
		(relay: Relay, { runnerName, times }: Ended) =>
			relay.store.observe(completed(1, runnerName), LATER, undefined, times),
	],
] as const;

describe.each(endings)("when the cache is lost and %s", (_case, finishLost) => {
	const ran = { runnerName: runner(leaseId(1)), times: RAN };

	it.each(["meter", "settle"] as const)(
		"bills the job's time once (%s)",
		async (variant) => {
			const relay = planned(RESERVED_SECONDS, variant);
			await relay.store.reserve(account, job(1), NOW);
			relay.flush();
			await finishLost(relay, ran);
			await finishLost(relay, ran);
			await relay.store.activeLeases();
			expect([...relay.usage.values()]).toMatchObject([
				{
					tenantId: "hobo-labs",
					usageKey: `ci:${leaseId(1)}`,
					eventType: "run.compute",
					resource: "box-isolated",
					quantity: RAN_SECONDS,
					attribution: { run: leaseId(1) },
				},
			]);
			expect(relay.held.size).toBe(0);
			expect(
				new Set(relay.settled.map(({ admissionKey }) => admissionKey)),
			).toEqual(new Set(variant === "settle" ? [`ci:${leaseId(1)}`] : []));
			expect(await relay.store.all()).toEqual([]);
		},
	);

	it("keeps the usage already recorded from the lease", async () => {
		const relay = planned(RESERVED_SECONDS);
		await relay.store.reserve(account, job(1), NOW);
		await finish(relay, 1, 2);
		relay.flush();
		await finishLost(relay, ran);
		expect([...relay.usage.values()].map(({ quantity }) => quantity)).toEqual([
			120,
		]);
	});

	it("bills it after a billing outage", async () => {
		const relay = planned(RESERVED_SECONDS);
		await relay.store.reserve(account, job(1), NOW);
		relay.flush();
		relay.outage.active = true;
		await expect(finishLost(relay, ran)).rejects.toThrow("not metered yet");
		expect(relay.usage.size).toBe(0);
		expect(relay.diagnostics).toContain("hobo_ci_relay_metering_failed");
		relay.outage.active = false;
		await finishLost(relay, ran);
		expect([...relay.usage.values()].map(({ quantity }) => quantity)).toEqual([
			RAN_SECONDS,
		]);
		expect(relay.held.size).toBe(0);
	});

	it.each([false, true])(
		"starts the account's next job (metering down: %s)",
		async (down) => {
			const relay = planned(3 * RESERVED_SECONDS);
			await relay.store.reserve(account, job(1), NOW);
			relay.flush();
			relay.outage.metering = down;
			const billed = finishLost(relay, ran);
			if (down) await expect(billed).rejects.toThrow("not metered yet");
			else await billed;
			expect(await relay.store.reserve(account, job(2), LATER)).toMatchObject({
				id: leaseId(2),
				state: "reserved",
				offerId: "box-isolated",
			});
			const known = await relay.store.accountLeases("hobo-labs");
			expect(known.map(({ id }) => id)).toEqual([leaseId(2)]);
		},
	);

	it("only frees the reservation of a job with no running time", async () => {
		const relay = planned(RESERVED_SECONDS);
		await relay.store.reserve(account, job(1), NOW);
		relay.flush();
		await finishLost(relay, {
			...ran,
			times: { startedAt: RAN.completedAt, completedAt: RAN.startedAt },
		});
		expect(relay.usage.size).toBe(0);
		expect(relay.held.size).toBe(0);
	});

	it("bills nothing for another service's runner", async () => {
		const relay = planned(RESERVED_SECONDS);
		relay.flush();
		await finishLost(relay, {
			...ran,
			runnerName: "hobo-00000000-0000-4000-8000-000000000001",
		});
		expect(relay.usage.size).toBe(0);
	});
});

it("keeps the reservation of a runner that swapped jobs", async () => {
	const relay = planned(2 * RESERVED_SECONDS);
	await relay.store.reserve(account, job(1), NOW);
	await relay.store.reserve(account, job(2), NOW);
	relay.flush();
	await relay.store.observe(
		completed(1, runner(leaseId(2))),
		LATER,
		undefined,
		RAN,
	);
	expect([...relay.usage.keys()]).toEqual([`ci:${leaseId(2)}`]);
	expect([...relay.held.keys()]).toEqual([`ci:${leaseId(1)}`]);
});

it("frees a finished job's other possible leases when a rebuild bills it", async () => {
	const relay = planned(RESERVED_SECONDS);
	await relay.store.reserve(account, job(1), NOW);
	relay.flush();
	await rebuildLease(
		relay.store,
		discovery({ runnerName: runner(leaseId(1, 1)), ...RAN }),
		job(1),
		LATER,
	);
	expect([...relay.usage.keys()]).toEqual([`ci:${leaseId(1, 1)}`]);
	expect(relay.held.size).toBe(0);
});

it.each([
	["box-isolated", "box-spare", "hobo-box-worker", false],
	["hobo-box-worker", "box-spare", "hobo-box-worker", true],
	["recovered-runner", "cloud", "github", true],
])(
	"names a lost lease's usage %s beside offer %s of %s",
	async (resource, spareId, provider, indexLost) => {
		const relay = planned(RESERVED_SECONDS);
		await relay.store.reserve(account, job(1), NOW);
		const config = configuration();
		const [offer] = config.accounts[0]?.offers ?? [];
		if (!offer) throw new Error("fixture offer");
		const spare = clone(OfferSchema, offer);
		spare.id = spareId;
		spare.provider = provider;
		config.accounts[0]?.offers.push(spare);
		relay.config.set(config);
		if (indexLost) relay.flush();
		else await relay.state.delete(relayCacheKeys("test").lease(leaseId(1)));
		await relay.store.observe(
			completed(1, runner(leaseId(1))),
			LATER,
			undefined,
			RAN,
		);
		expect([...relay.usage.values()].map((event) => event.resource)).toEqual([
			resource,
		]);
	},
);

it("bills nothing for a lost job that never got a runner", async () => {
	const relay = planned(RESERVED_SECONDS);
	await relay.store.reserve(account, job(1), NOW);
	relay.flush();
	await rebuildLease(relay.store, discovery(RAN), job(1), LATER);
	expect(relay.usage.size).toBe(0);
	expect(relay.held.size).toBe(0);
});

it("leaves a lease the cache still holds to its own settlement", async () => {
	const relay = planned(2 * RESERVED_SECONDS);
	await relay.store.reserve(account, job(2), NOW);
	await rebuildLease(
		relay.store,
		discovery({ runnerName: runner(leaseId(2)), ...RAN }),
		job(1),
		LATER,
	);
	expect(relay.usage.size).toBe(0);
	expect([...relay.held.keys()]).toEqual([`ci:${leaseId(2)}`]);
});

it("cancels a finished job's duplicate reservation while billing is down", async () => {
	const relay = planned(2 * RESERVED_SECONDS);
	const duplicate = await relay.store.reserve(account, job(1), NOW);
	if (!duplicate) throw new Error("reservation");
	relay.flush();
	const runnerName = runner(leaseId(1, 1));
	await rebuildLease(
		relay.store,
		discovery({ status: "in_progress", runnerName }),
		job(1),
		LATER,
	);
	await relay.store.rebuildAccess().createLease(duplicate, 0, "runner");
	const deliver = () =>
		relay.store.observe(completed(1, runnerName), LATER, undefined, RAN);
	relay.outage.active = true;
	await expect(deliver()).rejects.toThrow("not metered yet");
	expect((await relay.store.get(duplicate.id))?.state).toBe("cancelled");
	relay.outage.active = false;
	await deliver();
	expect([...relay.usage.keys()]).toEqual([`ci:${leaseId(1, 1)}`]);
});

describe("a rebuild that cannot bill a finished job", () => {
	const ranOn = runner(leaseId(1, 1));
	const lost = async () => {
		const relay = planned(2 * RESERVED_SECONDS);
		await relay.store.reserve(account, job(1), NOW);
		relay.flush();
		relay.outage.metering = true;
		return relay;
	};
	const finished = discovery({ runnerName: ranOn, ...RAN });

	it("still frees the other leases and ends the job, then bills on a repeat", async () => {
		const relay = await lost();
		const rebuild = () => rebuildLease(relay.store, finished, job(1), LATER);
		await expect(rebuild()).rejects.toThrow("not metered yet");
		expect(relay.held.size).toBe(0);
		const { record } =
			(await relay.store.rebuildAccess().readJob("101:1:1")) ?? {};
		expect(record?.state).toBe("terminal");
		relay.outage.metering = false;
		await rebuild();
		expect([...relay.usage.keys()]).toEqual([`ci:${leaseId(1, 1)}`]);
	});

	it("goes on to the run's other jobs and leaves the bill to GitHub's event", async () => {
		const relay = await lost();
		const listed = (id: number, runner_name: string) => ({
			id,
			run_id: 900,
			run_attempt: 1,
			status: "in_progress",
			labels: ["hobo"],
			runner_name,
		});
		const result = await rebuildInflight(
			relay.store,
			{
				...finished,
				job: async (found) =>
					found.id === 1
						? finished.job(found)
						: { status: "in_progress", runnerName: runner(leaseId(2)) },
			},
			{
				request: async (_installation, path) =>
					Response.json(
						path.includes("/jobs")
							? { jobs: [listed(1, ranOn), listed(2, runner(leaseId(2)))] }
							: {
									workflow_runs: path.includes("status=in_progress")
										? [{ id: 900 }]
										: [],
								},
					),
			},
			LATER,
		);
		expect(result).toEqual({
			accounts: ["hobo-labs"],
			marked: ["hobo-labs"],
			outcomes: { unmetered: 1, rebuilt: 1 },
		});
		relay.outage.metering = false;
		await relay.store.observe(completed(1, ranOn), LATER, undefined, RAN);
		expect([...relay.usage.keys()]).toEqual([`ci:${leaseId(1, 1)}`]);
	});
});

describe("a lease rebuilt without its offer", () => {
	const runnerName = runner(leaseId(1));
	const rebuilt = async () => {
		const relay = planned(RESERVED_SECONDS);
		await relay.store.reserve(account, job(1), NOW);
		relay.flush();
		await rebuildLease(
			relay.store,
			discovery({ status: "in_progress", runnerName }),
			job(1),
			LATER,
		);
		const deliver = (times: GithubJobTimes = RAN) =>
			relay.store.observe(completed(1, runnerName), LATER, undefined, times);
		return { ...relay, deliver };
	};

	it("is billed when its job ends, repeating a failed delivery", async () => {
		const relay = await rebuilt();
		relay.outage.active = true;
		await expect(relay.deliver()).rejects.toThrow("not metered yet");
		relay.outage.active = false;
		await relay.deliver();
		await relay.deliver();
		expect([...relay.usage.values()].map(({ quantity }) => quantity)).toEqual([
			RAN_SECONDS,
		]);
		expect(relay.held.size).toBe(0);
	});

	it("frees its reservation when its job had no running time", async () => {
		const relay = await rebuilt();
		await relay.deliver({});
		expect(relay.usage.size).toBe(0);
		expect(relay.held.size).toBe(0);
	});

	it("is billed when it was cancelled before its job's end arrived", async () => {
		const relay = await rebuilt();
		const access = relay.store.rebuildAccess();
		await access.cancel(leaseId(1), ["uncertain"], LATER);
		expect((await relay.store.get(leaseId(1)))?.state).toBe("cancelled");
		await relay.deliver();
		expect([...relay.usage.values()].map(({ quantity }) => quantity)).toEqual([
			RAN_SECONDS,
		]);
	});
});

it("settles a finished lease through a plan that settles for itself", async () => {
	const relay = planned(RESERVED_SECONDS, "settle");
	await relay.store.reserve(account, job(1), NOW);
	relay.outage.active = true;
	await finish(relay, 1, 2);
	relay.outage.active = false;
	relay.clock.advance(30_000);
	await relay.store.activeLeases();
	expect(relay.settled).toHaveLength(2);
	expect(relay.settled[0]).toEqual(relay.settled[1]);
	expect([...relay.usage.values()].map(({ quantity }) => quantity)).toEqual([
		120,
	]);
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
