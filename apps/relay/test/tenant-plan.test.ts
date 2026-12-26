import { randomBytes } from "node:crypto";
import { create, fromJsonString, toJsonString } from "@bufbuild/protobuf";
import {
	AccountSchema,
	ConfigurationSchema,
	ConnectionSchema,
	type Job,
	JobSchema,
	OfferSchema,
} from "@hobo/ci-core";
import {
	CI_PLAN_PAUSE_MS,
	createCiPlanEndpoint,
} from "@hobo/ci-core/plan-endpoint";
import { parseTenantId, type UsageEvent } from "@hobo/core";
import type { KvRedisExecutor } from "@hobo/data-kv";
import { createRespExecutor } from "@hobo/data-kv/resp";
import {
	BILLABLE_USAGE,
	createPostgresTenantBilling,
} from "@hobo/economics-billing";
import { Pool } from "pg";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	forwardQueueHandoff,
	redeliverRefusedWakeup,
} from "../src/queue-forwarding.js";
import {
	parseRelayQueueMessage,
	RELAY_QUEUE_TOPICS,
} from "../src/relay-queue.js";
import { keepPlanUsage } from "../src/tenant-plan.js";
import {
	ORIGIN,
	openStatelessRelay,
	relayEntries,
	type StatelessHarness,
} from "./stateless-harness.js";

const JOB = 4001;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const PLAN_ORIGIN = "https://plan.example.test";

beforeEach(() => {
	vi.spyOn(console, "error").mockImplementation(() => undefined);
	return () => vi.restoreAllMocks();
});

type Plan = Parameters<typeof createCiPlanEndpoint>[0]["plan"];

function planHost(ledger?: Plan) {
	const token = randomBytes(32).toString("base64url");
	const held = new Set<string>();
	const usage = new Map<string, UsageEvent>();
	const calls: string[] = [];
	const down = { all: false, tenant: "", replies: false, rejects: false };
	const endpoint = createCiPlanEndpoint({
		token,
		onFailure: () => undefined,
		plan: ledger ?? {
			admission: {
				async admit({ tenantId, admissionKey }) {
					if (down.tenant === tenantId) throw new Error("billing unavailable");
					if (usage.has(admissionKey))
						throw Object.assign(new Error("already metered"), {
							code: "admission-released",
						});
					const admission = held.has(admissionKey) ? "existing" : "created";
					held.add(admissionKey);
					return {
						verdict: "allow",
						planId: "fixture",
						planRevision: 1,
						admission,
					};
				},
				release: async ({ admissionKey }) => held.delete(admissionKey),
			},
			metering: {
				sinkId: "memory",
				emit(event) {
					if (usage.has(event.usageKey))
						throw Object.assign(new Error("already metered"), {
							code: "usage-conflict",
						});
					usage.set(event.usageKey, event);
				},
			},
		},
	});
	return {
		held,
		usage,
		calls,
		down,
		settings: { HOBO_CI_PLAN_ORIGIN: PLAN_ORIGIN, HOBO_CI_PLAN_TOKEN: token },
		async answer(request: Request): Promise<Response | undefined> {
			const url = new URL(request.url);
			if (url.origin !== PLAN_ORIGIN) return undefined;
			calls.push(url.pathname);
			if (down.all) throw new Error("connection refused");
			if (down.rejects) return new Response(null, { status: 400 });
			const { status, body } = await endpoint({
				method: request.method,
				path: url.pathname,
				authorization: request.headers.get("authorization") ?? undefined,
				body: await request.text(),
			});
			if (down.replies) throw new Error("connection reset");
			return new Response(body ?? null, { status });
		},
	};
}

type Host = ReturnType<typeof planHost>;

const open = (
	host: Host,
	options: Parameters<typeof openStatelessRelay>[0] = {},
) =>
	openStatelessRelay({
		...options,
		githubFor: host.answer,
		settings: { ...host.settings, ...options.settings },
	});

const usageMessages = (h: StatelessHarness) =>
	h.queued.filter((entry) => entry.topic === RELAY_QUEUE_TOPICS.usage);

async function deliverUsage(h: StatelessHarness) {
	for (const entry of usageMessages(h)) {
		const now = h.clock.nowMs();
		if (entry.expiresMs <= now) {
			h.queued.splice(h.queued.indexOf(entry), 1);
			continue;
		}
		if (entry.dueMs > now) continue;
		entry.deliveries += 1;
		const message = parseRelayQueueMessage(entry.payload);
		if (message.kind !== "plan-usage") throw new Error("not plan usage");
		try {
			await keepPlanUsage({
				usage: message.usage,
				createdAt: new Date(entry.createdMs),
				nowMs: now,
				send: h.send,
				deliver: () =>
					forwardQueueHandoff({
						origin: ORIGIN,
						secret: h.entries.CRON_SECRET,
						body: entry.payload,
						fetch: (input, init) => h.relay.handle(new Request(input, init)),
					}),
			});
			h.queued.splice(h.queued.indexOf(entry), 1);
		} catch (error) {
			const directive = await redeliverRefusedWakeup(error, {
				messageId: String(entry.seq),
				deliveryCount: entry.deliveries,
				createdAt: new Date(entry.createdMs),
				expiresAt: new Date(entry.expiresMs),
				topicName: entry.topic,
				consumerGroup: "plan-usage",
				region: "iad1",
			});
			if (!directive || !("afterSeconds" in directive)) throw error;
			entry.dueMs = now + directive.afterSeconds * 1000;
		}
	}
}

async function startJob(h: StatelessHarness, accountId = "hobo-labs") {
	await h.relay.run({
		kind: "repair",
		source: "static",
		platformSchedule: false,
	});
	h.jobs.set(JOB, {
		id: JOB,
		status: "queued",
		runnerName: null,
		runnerId: null,
	});
	await h.webhook("queued", JOB);
	await h.drain(RELAY_QUEUE_TOPICS.intake);
	const [lease] = await h.relay.store.accountLeases(accountId);
	if (!lease) throw new Error("no lease");
	return lease;
}

async function endJob(h: StatelessHarness, lease: { id: string }) {
	const github = h.github.job(JOB);
	github.status = "in_progress";
	github.runnerName = `hobo-${lease.id}`;
	github.runnerId = 31;
	await h.webhook("in_progress", JOB);
	await h.drain(RELAY_QUEUE_TOPICS.intake);
	github.status = "completed";
	const vm = h.vms.get(`hobo-${lease.id}`);
	if (!vm) throw new Error("no guest vm");
	vm.exitCode = 0;
	await h.webhook("completed", JOB);
	h.clock.advance(3 * MINUTE);
	await h.drain(RELAY_QUEUE_TOPICS.intake);
	await h.drain(RELAY_QUEUE_TOPICS.steps);
	expect((await h.relay.store.get(lease.id))?.state).toBe("completed");
}

const billed = (host: Host, leaseId: string) => {
	expect([...host.usage.keys()]).toEqual([
		`ci:${leaseId}`,
		`ci:${leaseId}:egress`,
	]);
	expect(host.usage.get(`ci:${leaseId}`)).toMatchObject({
		tenantId: "hobo-labs",
		eventType: "run.compute",
		quantity: 60,
	});
	expect(host.held.size).toBe(0);
};

function twoAccounts(): string {
	const config = fromJsonString(
		ConfigurationSchema,
		relayEntries(Date.now(), "x").HOBO_CI_CONFIG_JSON,
	);
	const [account] = config.accounts;
	const [connection] = config.connections;
	if (!account || !connection) throw new Error("fixture account");
	config.accounts.push(
		create(AccountSchema, {
			...account,
			id: "other-co",
			offers: account.offers.map((offer) =>
				create(OfferSchema, { ...offer, providerAccountId: "team_other" }),
			),
		}),
	);
	config.connections.push(
		create(ConnectionSchema, {
			...connection,
			accountId: "other-co",
			repository: "Other/Repo",
			repositoryId: 202,
			installationId: 20,
		}),
	);
	return toJsonString(ConfigurationSchema, config);
}

const demand = (id: number, other = false): Job =>
	create(JobSchema, {
		id,
		runId: 900,
		runAttempt: 1,
		repositoryId: other ? 202 : 101,
		installationId: other ? 20 : 10,
		repository: other ? "Other/Repo" : "Org/Repo",
		labels: ["hobo"],
		action: "queued",
		isolatedRequired: true,
	});

describe("the relay's plan host", () => {
	it("keeps one account's job queued while its plan cannot answer, and starts another account's", async () => {
		const host = planHost();
		const h = await open(host, {
			settings: { HOBO_CI_CONFIG_JSON: twoAccounts() },
		});
		const { store } = h.relay;
		for (const id of ["hobo-labs", "other-co"])
			await store.markHoldsKnown(id, h.clock.now());
		const accounts = (await store.configuration())?.configuration?.accounts;
		const [first, second] = accounts ?? [];
		if (!first || !second) throw new Error("fixture accounts");
		host.down.tenant = "hobo-labs";
		await store.queue(demand(1), h.clock.now());
		await store.queue(demand(2, true), h.clock.now());
		const reserve = () => store.reserve(first, demand(1), h.clock.now());
		expect(await reserve()).toBeUndefined();
		expect(
			await store.reserve(second, demand(2, true), h.clock.now()),
		).toMatchObject({ state: "reserved" });
		expect((await store.pendingJobs()).map(({ id }) => id)).toEqual([1]);
		expect(h.lines).toContainEqual({
			event: "hobo_ci_relay_plan_unavailable",
			accountId: "hobo-labs",
		});

		const asked = host.calls.length;
		host.down.tenant = "";
		expect(await reserve()).toBeUndefined();
		expect(host.calls).toHaveLength(asked);
		h.clock.advance(CI_PLAN_PAUSE_MS);
		expect(await reserve()).toMatchObject({ state: "reserved" });
	});

	it("settles a job that ends in an outage, and bills it once when the host is back", async () => {
		const host = planHost();
		const h = await open(host);
		const lease = await startJob(h);
		host.down.all = true;
		await endJob(h, lease);
		expect(await h.relay.store.activeLeases()).toEqual([]);
		expect(usageMessages(h)).toHaveLength(1);

		await deliverUsage(h);
		const [waiting] = usageMessages(h);
		expect(waiting?.dueMs).toBeGreaterThanOrEqual(
			h.clock.nowMs() + CI_PLAN_PAUSE_MS,
		);
		expect(console.error).toHaveBeenCalledWith(
			expect.stringContaining("hobo_ci_plan_usage_undelivered"),
		);
		h.wipeCache();
		host.down.all = false;
		h.clock.advance(2 * DAY);
		await deliverUsage(h);
		billed(host, lease.id);
		expect(usageMessages(h)).toEqual([]);
	});

	it("loses no usage in an outage longer than the queue keeps a message", async () => {
		const host = planHost();
		const h = await open(host);
		const lease = await startJob(h);
		host.down.all = true;
		await endJob(h, lease);
		for (let elapsed = 0; elapsed < 15 * DAY; elapsed += 30 * MINUTE) {
			await deliverUsage(h);
			expect(usageMessages(h)).toHaveLength(1);
			h.clock.advance(30 * MINUTE);
		}
		expect(usageMessages(h).map(({ key }) => key)).toEqual([
			`ci:${lease.id}:2`,
		]);
		host.down.all = false;
		await deliverUsage(h);
		billed(host, lease.id);
		expect(usageMessages(h)).toEqual([]);
	});

	it("bills once when the host's reply is lost", async () => {
		const host = planHost();
		const h = await open(host);
		const lease = await startJob(h);
		await endJob(h, lease);
		host.down.replies = true;
		await deliverUsage(h);
		billed(host, lease.id);
		expect(usageMessages(h)).toHaveLength(1);
		host.down.replies = false;
		h.clock.advance(CI_PLAN_PAUSE_MS);
		await deliverUsage(h);
		billed(host, lease.id);
		expect(usageMessages(h)).toEqual([]);
	});

	it("keeps an account's pause when the relay is composed again", async () => {
		const host = planHost();
		const settings = { HOBO_CI_CONFIG_JSON: twoAccounts() };
		const reserve = async () => {
			const h = await open(host, { settings });
			const { store } = h.relay;
			await store.markHoldsKnown("hobo-labs", h.clock.now());
			const state = await store.configuration();
			const [account] = state?.configuration?.accounts ?? [];
			if (!account) throw new Error("fixture account");
			await store.queue(demand(1), h.clock.now());
			return store.reserve(account, demand(1), h.clock.now());
		};
		host.down.tenant = "hobo-labs";
		expect(await reserve()).toBeUndefined();
		const asked = host.calls.length;
		expect(asked).toBeGreaterThan(0);
		host.down.tenant = "";
		expect(await reserve()).toBeUndefined();
		expect(host.calls).toHaveLength(asked);
	});

	it("keeps usage the host rejects, names it, and asks again hourly", async () => {
		const host = planHost();
		const h = await open(host);
		const lease = await startJob(h);
		await endJob(h, lease);
		host.down.rejects = true;
		for (let hour = 0; hour < 8 * 24; hour += 1) {
			await deliverUsage(h);
			const [waiting] = usageMessages(h);
			if (!waiting) throw new Error("usage dropped");
			if (waiting.deliveries > 0)
				expect(waiting.dueMs).toBe(h.clock.nowMs() + 60 * MINUTE);
			h.clock.advance(60 * MINUTE);
		}
		expect(console.error).toHaveBeenCalledWith(
			expect.stringContaining("hobo_ci_plan_usage_rejected"),
		);
		expect(console.error).not.toHaveBeenCalledWith(
			expect.stringContaining("hobo_ci_plan_usage_undelivered"),
		);
		host.down.rejects = false;
		await deliverUsage(h);
		billed(host, lease.id);
		expect(usageMessages(h)).toEqual([]);
	});

	it("queues the usage once when the queue refused it at first", async () => {
		const host = planHost();
		const refusing = { active: true };
		const h = await open(host, {
			failSend: (topic) =>
				refusing.active && topic === RELAY_QUEUE_TOPICS.usage,
		});
		const lease = await startJob(h);
		await endJob(h, lease);
		expect(usageMessages(h)).toEqual([]);
		expect(h.lines).toContainEqual({
			event: "hobo_ci_relay_metering_failed",
			accountId: "hobo-labs",
		});
		refusing.active = false;
		h.clock.advance(CI_PLAN_PAUSE_MS);
		await h.relay.store.activeLeases();
		await h.relay.store.activeLeases();
		expect(usageMessages(h)).toHaveLength(1);
		await deliverUsage(h);
		billed(host, lease.id);
	});

	it("asks nobody without a plan host, and keeps usage already queued", async () => {
		const host = planHost();
		const planned = await open(host);
		await endJob(planned, await startJob(planned));
		const [message] = usageMessages(planned);
		if (!message) throw new Error("no usage");

		const h = await openStatelessRelay({ githubFor: host.answer });
		const asked = host.calls.length;
		await endJob(h, await startJob(h));
		expect(usageMessages(h)).toEqual([]);
		h.queued.push(message);
		await deliverUsage(h);
		expect(usageMessages(h)).toHaveLength(1);
		expect(host.calls).toHaveLength(asked);
	});
});

function isolatedCache(cache: KvRedisExecutor) {
	const prefix = `relay-plan:${randomBytes(16).toString("hex")}:`;
	const owned = new Set<string>();
	const scoped = (key: string) => {
		const name = prefix + key;
		owned.add(name);
		return name;
	};
	const engine: KvRedisExecutor = {
		execute([verb, ...args]) {
			if (verb === "EVAL" || verb === "EVALSHA") {
				const count = Number(args[1]);
				if (
					!Number.isSafeInteger(count) ||
					count < 0 ||
					count > args.length - 2
				)
					throw new Error("Invalid script key count");
				return cache.execute([
					verb,
					...args.slice(0, 2),
					...args.slice(2, 2 + count).map(scoped),
					...args.slice(2 + count),
				]);
			}
			if (verb === "DEL") return cache.execute([verb, ...args.map(scoped)]);
			if ((verb === "HMGET" || verb === "PEXPIRE") && args[0] !== undefined)
				return cache.execute([verb, scoped(args[0]), ...args.slice(1)]);
			throw new Error(`Unexpected relay cache command ${verb}`);
		},
	};
	async function loseCache() {
		if (owned.size === 0) return;
		const reply = await cache.execute(["DEL", ...owned]);
		expect(reply).toEqual({ kind: "value", value: expect.any(Number) });
		owned.clear();
	}
	return { engine, loseCache };
}

it("loses only this plan test's cache keys and reports a refused reset", async () => {
	const commands: Array<readonly string[]> = [];
	const { engine, loseCache } = isolatedCache({
		async execute(command) {
			commands.push(command);
			if (command[0] === "DEL") return { kind: "error", message: "refused" };
			return { kind: "value", value: null };
		},
	});
	await engine.execute(["HMGET", "job", "v"]);
	await engine.execute(["EVAL", "script", "2", "job", "usage", "payload"]);
	await expect(loseCache()).rejects.toThrow();
	const job = commands[0]?.[1];
	const usage = commands[1]?.[4];
	expect(job).toMatch(/^relay-plan:[a-f0-9]+:job$/u);
	expect(usage).toMatch(/^relay-plan:[a-f0-9]+:usage$/u);
	expect(commands[1]).toEqual(["EVAL", "script", "2", job, usage, "payload"]);
	expect(commands[2]).toEqual(["DEL", job, usage]);
});

const postgresUrl = process.env.HOBO_TEST_POSTGRES_URL;
const valkeyUrl = process.env.HOBO_TEST_VALKEY_URL;

describe.skipIf(!postgresUrl || !valkeyUrl)(
	"the relay's plan host on PostgreSQL with a Valkey cache",
	() => {
		async function openLive(cleanup: AsyncDisposableStack) {
			const today = new Date();
			const nextMonthMs = Date.UTC(
				today.getUTCFullYear(),
				today.getUTCMonth() + 1,
			);
			const periodId = today.toISOString().slice(0, 7);
			vi.useFakeTimers({
				toFake: ["Date"],
				now: Math.min(today.getTime(), nextMonthMs - 2 * DAY),
			});
			cleanup.defer(() => {
				vi.useRealTimers();
			});
			const pool = new Pool({ connectionString: postgresUrl, max: 4 });
			cleanup.defer(() => pool.end());
			const cache = createRespExecutor({ url: valkeyUrl ?? "" });
			cleanup.defer(() => cache.close());
			const { engine, loseCache } = isolatedCache(cache);
			cleanup.defer(loseCache);
			let nowMs = () => Date.now();
			const billing = createPostgresTenantBilling({
				pool,
				now: () => new Date(nowMs()).toISOString(),
			});
			const accountId = `acct-${randomBytes(6).toString("hex")}`;
			const tenantId = parseTenantId(accountId);
			const planId = `fixture-${accountId}`;
			await billing.publishPlan({
				planId,
				revision: 1,
				currency: "USD",
				baseFeeMinor: 0,
				discountBasisPoints: 0,
				platformFeeBasisPoints: 0,
				meters: [
					{
						...BILLABLE_USAGE.compute,
						category: "CI compute",
						includedQuantity: "0",
						unitPriceMinor: "1",
						limitQuantity: "500",
					},
					{
						...BILLABLE_USAGE.egress,
						category: "CI egress",
						includedQuantity: "0",
						unitPriceMinor: "0",
					},
				],
			});
			await billing.subscribe({
				tenantId,
				planId,
				planRevision: 1,
				effectivePeriod: periodId,
			});
			const host = planHost({ admission: billing, metering: billing });
			const h = await open(host, {
				accountId,
				cacheEngine: engine,
			});
			nowMs = h.clock.nowMs;
			return {
				host,
				h,
				accountId,
				loseCache,
				async computeBilled() {
					nowMs = () => nextMonthMs;
					const { lines } = await billing.closePeriod({
						tenantId,
						periodId,
					});
					return lines.find(({ category }) => category === "CI compute")
						?.quantity;
				},
			};
		}

		it("holds a job through an outage, keeps to the plan, and bills once after a second outage and a lost cache", async () => {
			await using cleanup = new AsyncDisposableStack();
			const { h, host, accountId, loseCache, computeBilled } =
				await openLive(cleanup);
			const { store } = h.relay;
			await store.markHoldsKnown(accountId, h.clock.now());
			const [account] =
				(await store.configuration())?.configuration?.accounts ?? [];
			if (!account) throw new Error("fixture account");

			host.down.all = true;
			await store.queue(demand(JOB), h.clock.now());
			const reserve = (id: number) =>
				store.reserve(account, demand(id), h.clock.now());
			expect(await reserve(JOB)).toBeUndefined();
			expect((await store.pendingJobs()).map(({ id }) => id)).toEqual([JOB]);

			host.down.all = false;
			h.clock.advance(CI_PLAN_PAUSE_MS);
			const lease = await startJob(h, accountId);
			expect((await startJob(h, accountId)).id).toBe(lease.id);
			await store.queue(demand(5), h.clock.now());
			expect(await reserve(5)).toBeUndefined();
			expect((await store.pendingJobs()).map(({ id }) => id)).toEqual([5]);

			host.down.all = true;
			await endJob(h, lease);
			const [usage] = usageMessages(h);
			if (!usage) throw new Error("no usage");
			await deliverUsage(h);
			expect(usageMessages(h)).toHaveLength(1);
			await loseCache();

			host.down.all = false;
			h.clock.advance(DAY);
			await deliverUsage(h);
			expect(usageMessages(h)).toEqual([]);
			h.queued.push({ ...usage, dueMs: 0, expiresMs: h.clock.nowMs() + DAY });
			await deliverUsage(h);
			expect(usageMessages(h)).toEqual([]);
			expect(await computeBilled()).toBe("60");
		});

		it("bills a job once from GitHub's times when the cache is lost while it runs", async () => {
			await using cleanup = new AsyncDisposableStack();
			const { h, accountId, loseCache, computeBilled } =
				await openLive(cleanup);
			const lease = await startJob(h, accountId);
			await loseCache();
			const startedMs = h.clock.nowMs();
			h.clock.advance(3 * MINUTE);
			Object.assign(h.github.job(JOB), {
				status: "completed",
				runnerName: `hobo-${lease.id}`,
				runnerId: 31,
				startedAt: new Date(startedMs).toISOString(),
				completedAt: new Date(startedMs + 45_000).toISOString(),
			});
			for (let repeat = 0; repeat < 2; repeat += 1) {
				await h.webhook("completed", JOB);
				await h.drain(RELAY_QUEUE_TOPICS.intake);
				await h.drain(RELAY_QUEUE_TOPICS.steps);
				await deliverUsage(h);
			}
			expect(usageMessages(h)).toEqual([]);
			expect(await computeBilled()).toBe("45");
		});
	},
);
