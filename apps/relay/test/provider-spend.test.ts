import { create } from "@bufbuild/protobuf";
import {
	AccountSchema,
	ConfigurationSchema,
	ConnectionSchema,
	OfferSchema,
} from "@hobo/ci-core";
import { relayCacheKeys } from "@hobo/ci-gh-actions/relay-cache";
import {
	createMemoryRedisExecutor,
	createRedisEphemeralState,
	meterExecutor,
} from "@hobo/data-kv";
import { describe, expect, it, vi } from "vitest";
import { CacheProviderSpend, settledWithin } from "../src/provider-spend.js";
import { RELAY_QUEUE_TOPICS } from "../src/relay-queue.js";
import { openStatelessRelay, TEAM } from "./stateless-harness.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const START = Date.parse("2026-11-17T12:00:00.000Z");
const MONTH = "2026-11-01T00:00:00.000Z";
const DAY = "2026-11-16T08:00:00.000Z";

const accountFor = (payer: string) =>
	create(AccountSchema, {
		id: "acct",
		offers: [
			create(OfferSchema, {
				id: "sandbox",
				provider: "vercel",
				backend: "sandbox",
				providerAccountId: payer,
			}),
			create(OfferSchema, {
				id: "hosted",
				provider: "github",
				backend: "gh-actions",
				providerAccountId: "org",
			}),
		],
	});

const account = accountFor(TEAM);

function configurationFor(repository: string, payer: string, stale?: number) {
	return create(ConfigurationSchema, {
		accounts: [accountFor(payer)],
		connections: [
			...(stale === undefined
				? []
				: [
						create(ConnectionSchema, {
							accountId: "acct",
							repository: "Org/Old",
							installationId: stale,
						}),
					]),
			create(ConnectionSchema, {
				accountId: "acct",
				repository,
				installationId: 10,
			}),
		],
	});
}

function charges(startMs: number, usd: number): Response {
	const row = {
		BillingCurrency: "USD",
		ChargeCategory: "Usage",
		ChargePeriodStart: new Date(startMs).toISOString(),
		ChargePeriodEnd: new Date(startMs + 24 * HOUR).toISOString(),
		EffectiveCost: usd,
		ServiceName: "Sandbox Active CPU",
	};
	return new Response(`${JSON.stringify(row)}\n`);
}

function open(
	options: Readonly<{
		repository?: string;
		vercelToken?: string;
		payer?: string;
		staleInstallation?: number;
	}> = {},
) {
	const vendor = {
		usd: 7.5,
		githubUsd: 6,
		down: false,
		cacheDown: false,
		configDown: false,
	};
	const requests: { url: URL; authorization: string | null }[] = [];
	const lines: { event: string; provider: string }[] = [];
	let nowMs = START;
	const engine = createMemoryRedisExecutor({ now: () => nowMs });
	const meter = meterExecutor({
		execute: (command) => {
			if (vendor.cacheDown) throw new Error("cache unreachable");
			return engine.execute(command);
		},
	});
	const state = createRedisEphemeralState({ executor: meter });
	const instance = () =>
		new CacheProviderSpend({
			state,
			environment: "production",
			current: async () => {
				if (vendor.configDown) throw new Error("config service unreachable");
				return {
					configuration: configurationFor(
						options.repository ?? "Org/Repo",
						options.payer ?? TEAM,
						options.staleInstallation,
					),
					vercelToken: options.vercelToken,
				};
			},
			installationToken: async (id) => {
				if (id === options.staleInstallation) throw new Error("not installed");
				return `installation-${id}`;
			},
			fetch: async (input, init) => {
				const url = new URL(String(input));
				requests.push({
					url,
					authorization: new Headers(init?.headers).get("authorization"),
				});
				if (vendor.down) return new Response(null, { status: 503 });
				if (url.origin === "https://api.vercel.com")
					return charges(Date.parse(DAY), vendor.usd);
				if (url.pathname === "/orgs/org")
					throw new Error("the plan is not needed");
				return Response.json({
					usageItems: [
						{
							product: "Actions",
							unitType: "Minutes",
							quantity: 1_000,
							grossAmount: 6,
							netAmount: vendor.githubUsd,
						},
					],
				});
			},
			now: () => nowMs,
			log: (line) => lines.push({ ...line }),
		});
	return {
		vendor,
		requests,
		lines,
		meter,
		state,
		instance,
		account: accountFor(options.payer ?? TEAM),
		advance: (ms: number) => {
			nowMs += ms;
		},
	};
}

describe("provider spend on the relay's cache", () => {
	it("measures Vercel with the usage token and GitHub with the App, once an hour", async () => {
		const world = open({ vercelToken: "usage-token" });
		const spend = world.instance();
		expect(await spend.observed(account)).toEqual(new Map());
		await spend.refresh();
		const other = await world.instance().observed(account);
		expect(other.get("sandbox")).toMatchObject({
			monthSpentMicros: 7_500_000,
			coveredThrough: DAY,
		});
		expect(other.get("hosted")).toMatchObject({
			monthSpentMicros: 6_000_000,
			coveredThrough: MONTH,
		});
		const tokenFor = (origin: string) =>
			world.requests.find((entry) => entry.url.origin === origin)
				?.authorization;
		expect(tokenFor("https://api.vercel.com")).toBe("Bearer usage-token");
		expect(tokenFor("https://api.github.com")).toBe("Bearer installation-10");
		expect(
			world.requests[0] &&
				world.requests.some(
					(entry) => entry.url.searchParams.get("teamId") === TEAM,
				),
		).toBe(true);

		const asked = world.requests.length;
		world.advance(45 * MINUTE);
		await spend.refresh();
		expect(world.requests).toHaveLength(asked);
		world.vendor.usd = 9;
		world.advance(15 * MINUTE);
		await spend.refresh();
		expect((await spend.observed(account)).get("sandbox")).toMatchObject({
			monthSpentMicros: 9_000_000,
		});
	});

	it("charges nothing for GitHub minutes that were discounted", async () => {
		const world = open();
		world.vendor.githubUsd = 0;
		const spend = world.instance();
		await spend.refresh();
		expect((await spend.observed(account)).get("hosted")).toMatchObject({
			monthSpentMicros: 0,
		});
	});

	it("keeps the month's last reading while a provider is down, and asks again next tick", async () => {
		const world = open({ vercelToken: "usage-token" });
		const spend = world.instance();
		await spend.refresh();
		world.vendor.down = true;
		world.advance(HOUR);
		await spend.refresh();
		expect((await spend.observed(account)).get("sandbox")).toMatchObject({
			monthSpentMicros: 7_500_000,
		});
		expect(world.lines).toContainEqual({
			event: "hobo_ci_provider_spend_unmeasured",
			provider: "vercel",
		});
		world.vendor.down = false;
		world.vendor.usd = 8;
		world.advance(15 * MINUTE);
		await spend.refresh();
		expect((await spend.observed(account)).get("sandbox")).toMatchObject({
			monthSpentMicros: 8_000_000,
		});
	});

	it("drops last month's reading", async () => {
		const world = open();
		const spend = world.instance();
		await spend.refresh();
		world.advance(14 * 24 * HOUR);
		expect(await spend.observed(account)).toEqual(new Map());
	});

	it("budgets on the last reading while the config service is down", async () => {
		const world = open({ vercelToken: "usage-token" });
		const spend = world.instance();
		await spend.refresh();
		world.vendor.configDown = true;
		world.advance(2 * MINUTE);
		expect([...(await spend.observed(account)).keys()]).toEqual([
			"sandbox",
			"hosted",
		]);
		await expect(spend.refresh()).resolves.toBeUndefined();
		expect(world.lines.at(-1)).toEqual({
			event: "hobo_ci_provider_spend_unmeasured",
			provider: "all",
		});
	});

	it("asks nothing for a payer it cannot measure", async () => {
		const world = open({ repository: "Someone/Repo" });
		const spend = world.instance();
		await spend.refresh();
		expect(await spend.observed(account)).toEqual(new Map());
		expect(world.requests).toEqual([]);
	});

	it("measures the other payers when one id cannot name a cache record", async () => {
		const world = open({ payer: "Acme Team", vercelToken: "usage-token" });
		const spend = world.instance();
		await spend.refresh();
		const observed = await spend.observed(world.account);
		expect([...observed.keys()]).toEqual(["hosted"]);
	});

	it("reports a cache failure as unmeasured", async () => {
		const world = open();
		world.vendor.cacheDown = true;
		await world.instance().refresh();
		expect(world.lines).toEqual([
			{ event: "hobo_ci_provider_spend_unmeasured", provider: "github" },
		]);
	});

	it("keeps its last reading when the cache cannot be read", async () => {
		const world = open({ vercelToken: "usage-token" });
		await world.instance().refresh();
		const spend = world.instance();
		await spend.observed(world.account);
		world.advance(2 * MINUTE);
		world.vendor.cacheDown = true;
		const kept = await spend.observed(world.account);
		expect([...kept.keys()]).toEqual(["sandbox", "hosted"]);
		expect(await world.instance().observed(world.account)).toEqual(new Map());
	});

	it("tries the owner's other installation when one no longer works", async () => {
		const world = open({ staleInstallation: 9 });
		const spend = world.instance();
		await spend.refresh();
		expect((await spend.observed(account)).get("hosted")).toMatchObject({
			monthSpentMicros: 6_000_000,
		});
	});

	it("shares one cache read per payer a minute between budget checks", async () => {
		const world = open();
		const spend = world.instance();
		await Promise.all([spend.observed(account), spend.observed(account)]);
		expect(world.meter.usage().total).toBe(2);
		world.advance(MINUTE);
		await spend.observed(account);
		expect(world.meter.usage().total).toBe(4);
	});

	it("treats a malformed record as unmeasured and replaces it", async () => {
		const world = open();
		await world.state.putIfAbsent(
			relayCacheKeys("production").providerSpend("github", "org"),
			"{",
			60_000 as Parameters<typeof world.state.putIfAbsent>[2],
		);
		const spend = world.instance();
		expect(await spend.observed(account)).toEqual(new Map());
		await spend.refresh();
		expect((await spend.observed(account)).has("hosted")).toBe(true);
	});
});

describe("how long a repair tick waits for spend", () => {
	it("goes on after the wait, and at once when the reading is in", async () => {
		vi.useFakeTimers();
		try {
			let waited = false;
			const slow = settledWithin(new Promise(() => {}), 5_000).then(() => {
				waited = true;
			});
			await vi.advanceTimersByTimeAsync(4_999);
			expect(waited).toBe(false);
			await vi.advanceTimersByTimeAsync(1);
			await slow;
			await settledWithin(Promise.resolve(), 5_000);
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("the stateless relay on measured spend", () => {
	async function sandboxesFor(usd: number | undefined) {
		const asked: string[] = [];
		const h = await openStatelessRelay({
			settings: { VERCEL_USAGE_TOKEN: "usage-token" },
			githubFor: async (request) => {
				const { origin } = new URL(request.url);
				if (origin !== "https://api.vercel.com") return undefined;
				asked.push(origin);
				return usd === undefined
					? new Response(null, { status: 503 })
					: charges(Date.now() - HOUR, usd);
			},
		});
		await h.relay.run({
			kind: "repair",
			source: "static",
			platformSchedule: false,
		});
		h.jobs.set(4001, {
			id: 4001,
			status: "queued",
			runnerName: null,
			runnerId: null,
		});
		await h.webhook("queued", 4001);
		await h.drain(RELAY_QUEUE_TOPICS.intake);
		expect(asked).toHaveLength(1);
		return h.sandbox.creates;
	}

	it("refuses a job once Vercel reports the budget spent", async () => {
		expect(await sandboxesFor(10)).toBe(0);
	});

	it("admits it within the budget, and on configured spend when Vercel is down", async () => {
		expect(await sandboxesFor(2)).toBe(1);
		expect(await sandboxesFor(undefined)).toBe(1);
	});
});
