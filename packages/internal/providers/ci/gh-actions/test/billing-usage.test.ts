import { create } from "@bufbuild/protobuf";
import {
	JobFactSchema,
	type MinutesUsage,
	NO_ROUTE_FACTS,
} from "@hobo/ci-core";
import {
	InMemoryRouteFactsSource,
	InMemoryRouteJournal,
	minutesReaderConformance,
} from "@hobo/ci-core/runner-order/testing";
import { afterEach, describe, expect, it } from "vitest";
import {
	actionsMinutesUsed,
	GITHUB_INCLUDED_COMPUTE_SOURCE,
	GITHUB_INCLUDED_COMPUTE_USD,
	GithubMinutesReader,
	type GithubMinutesReaderDeps,
	githubBilledMinutes,
	includedMinutesOfPlan,
} from "../src/billing-usage.js";
import { answerRelayJob } from "../src/runner-order-catalog.js";
import {
	InMemoryRunnerOrderSource,
	testRelayJobMessage,
} from "../src/runner-order-testing.js";
import { loadPackagePact, pactWorlds } from "./support/pact-world.js";

const NOW = Date.UTC(2026, 10, 17, 12);
const BASE = "https://github.test";

const BILLING = loadPackagePact("github-billing-usage.pact.json");
const worlds = pactWorlds();

afterEach(() => worlds.assertHonoured());

const USAGE_PATH =
	"/organizations/octo/settings/billing/usage?year=2026&month=11";

function reader(init: Partial<GithubMinutesReaderDeps> = {}) {
	const world = worlds.open(BILLING);
	let now = NOW;
	const minutes = new GithubMinutesReader({
		fetch: world.fetchImpl,
		baseUrl: BASE,
		token: async () => "ghs_test",
		plan: undefined,
		recentMinutes: undefined,
		now: () => now,
		cacheMs: 60_000,
		...init,
	});
	return {
		minutes,
		world,
		asked: () => world.calls.map((call) => call.path),
		advance: (ms: number) => {
			now += ms;
		},
	};
}

describe("included compute per plan", () => {
	it("is read from GitHub's page and counted in Linux minutes", () => {
		expect(GITHUB_INCLUDED_COMPUTE_SOURCE).toMatch(
			/^https:\/\/docs\.github\.com\//u,
		);
		expect(includedMinutesOfPlan("free")).toBe(2_000);
		expect(includedMinutesOfPlan("Team")).toBe(3_000);
		expect(includedMinutesOfPlan("enterprise")).toBe(50_000);
		expect(includedMinutesOfPlan("legacy-plan")).toBeUndefined();
		expect([...GITHUB_INCLUDED_COMPUTE_USD.keys()]).toEqual([
			"free",
			"pro",
			"team",
			"enterprise",
		]);
	});

	it("counts only Actions compute minutes", () => {
		expect(
			actionsMinutesUsed([
				{
					product: "actions",
					unitType: "Minutes",
					quantity: 10,
					grossAmount: 0.06,
				},
				{ product: "Actions", unitType: "minutes", quantity: 3 },
				{
					product: "actions",
					unitType: "GigabyteHours",
					quantity: 99,
					grossAmount: 9,
				},
				{
					product: "copilot",
					unitType: "Minutes",
					quantity: 99,
					grossAmount: 9,
				},
			]),
		).toBeCloseTo(13, 10);
	});

	it("counts public-repository usage too (a known overcount)", () => {
		expect(
			actionsMinutesUsed([
				{
					product: "actions",
					unitType: "Minutes",
					quantity: 100,
					grossAmount: 0.6,
				},
			]),
		).toBeCloseTo(100, 10);
	});
});

describe("GithubMinutesReader (R07)", () => {
	it("keeps the minutes reader's rules", async () => {
		await minutesReaderConformance(() => reader().minutes);
	});

	it("reads an organization's usage against its plan", async () => {
		const { minutes, asked } = reader();
		expect(await minutes.usage("octo")).toEqual({
			usedMinutes: 1_800,
			includedMinutes: 3_000,
		});
		expect(asked()).toEqual(["/orgs/octo", USAGE_PATH]);
	});

	it("falls back to the user endpoints for a personal account", async () => {
		const { minutes, asked } = reader();
		expect(await minutes.usage("test-user")).toEqual({
			usedMinutes: 200,
			includedMinutes: 3_000,
		});
		expect(asked()).toEqual([
			"/orgs/test-user",
			"/users/test-user",
			"/organizations/test-user/settings/billing/usage?year=2026&month=11",
			"/users/test-user/settings/billing/usage?year=2026&month=11",
		]);
	});

	it("adds the burn of the last two hours from job facts", async () => {
		const asked: number[] = [];
		const { minutes } = reader({
			recentMinutes: async (_owner, sinceMs) => {
				asked.push(sinceMs);
				return 300;
			},
		});
		expect((await minutes.usage("octo"))?.burnPerHour).toBe(150);
		expect(asked).toEqual([NOW - 2 * 60 * 60_000]);
	});

	it("answers unmeasured, never throwing, without the permission or a token", async () => {
		expect(await reader().minutes.usage("locked-org")).toBeUndefined();
		expect(
			await reader({ token: async () => undefined }).minutes.usage("octo"),
		).toBeUndefined();
		const broken = reader({
			fetch: async () => Promise.reject(new TypeError("fetch failed")),
		});
		expect(await broken.minutes.usage("octo")).toBeUndefined();
		const recorded = worlds.open(BILLING).fetchImpl;
		const garbled = reader({
			fetch: async (input, init) =>
				String(input).includes("/settings/billing/usage")
					? new Response("<html>")
					: recorded(input, init),
		});
		expect(await garbled.minutes.usage("octo")).toBeUndefined();
		expect(await reader().minutes.usage("legacy-org")).toBeUndefined();
	});

	it("takes a plan the caller knows instead of reading it", async () => {
		const { minutes, asked } = reader({ plan: async () => "enterprise" });
		expect(await minutes.usage("octo")).toEqual({
			usedMinutes: 1_800,
			includedMinutes: 50_000,
		});
		expect(asked()).toEqual([USAGE_PATH]);
	});

	it("reuses one reading for the cache span", async () => {
		const { minutes, asked, advance } = reader();
		await minutes.usage("octo");
		await minutes.usage("Octo");
		expect(asked()).toHaveLength(2);
		advance(60_000);
		await minutes.usage("octo");
		expect(asked()).toHaveLength(4);
	});

	it("feeds the walk: the github step is used under its limit and passed over at it or when unmeasured", async () => {
		const answer = async (usage: MinutesUsage | undefined) => {
			const journal = new InMemoryRouteJournal();
			const result = await answerRelayJob(
				testRelayJobMessage({
					inputs: [
						["github", "ubuntu-24.04"],
						["depot", "depot-ubuntu-24.04"],
					],
				}),
				{
					order: new InMemoryRunnerOrderSource(
						new Map([
							[
								"octo/app",
								'{"steps":[{"key":"github","minutesLimitPercent":80},{"key":"depot"}]}',
							],
						]),
					),
					facts: new InMemoryRouteFactsSource(() => ({
						...NO_ROUTE_FACTS,
						repositoryAccess: {
							nowMs: NOW,
							observations: [
								{
									provider: "depot",
									label: "depot-ubuntu-24.04",
									repository: "octo/app",
									visibility: "private",
									ownerType: "organization",
									installed: true,
									enabled: true,
									repositorySelected: true,
									observedAt: new Date(NOW).toISOString(),
									runnerGroup: { repositories: "all", workflows: "all" },
								},
							],
						},
						minutes: usage,
					})),
					journal,
					nowMs: NOW,
					mode: "relay",
					node: "node-1",
					accountId: "acct-1",
					checks: undefined,
				},
			);
			const runner = result.outputs.find(
				(output) => output.name === "runner",
			)?.value;
			const skipped = journal.events
				.find((event) => event.type === "runner.route.Decided")
				?.decision?.skipped.map((skip) => skip.reason);
			return { runner, skipped };
		};
		const under = await answer(await reader().minutes.usage("octo"));
		expect(under.runner).toBe("ubuntu-24.04");
		const over = await answer(await reader().minutes.usage("over-org"));
		expect(over).toEqual({
			runner: "depot-ubuntu-24.04",
			skipped: ["minutes_limit"],
		});
		const runway = await answer(
			await reader({
				recentMinutes: async () => 1_300,
			}).minutes.usage("octo"),
		);
		expect(runway).toEqual({
			runner: "depot-ubuntu-24.04",
			skipped: ["minutes_runway"],
		});
		const unmeasured = await answer(
			await reader().minutes.usage("never-seen-owner"),
		);
		expect(unmeasured).toEqual({
			runner: "depot-ubuntu-24.04",
			skipped: ["minutes_limit"],
		});
	});
});

describe("githubBilledMinutes", () => {
	it("sums the part of each billed GitHub-hosted job inside the window", () => {
		const job = (init: Parameters<typeof create<typeof JobFactSchema>>[1]) =>
			create(JobFactSchema, {
				name: "test",
				conclusion: "success",
				billed: true,
				...init,
			});
		const since = NOW - 2 * 60 * 60_000;
		expect(
			githubBilledMinutes(
				[
					job({
						id: 1,
						labels: ["ubuntu-24.04"],
						startedAtMs: since - 600_000,
						completedAtMs: since + 600_000,
					}),
					job({ id: 2, labels: ["ubuntu-24.04"], startedAtMs: NOW - 300_000 }),
					job({
						id: 3,
						labels: ["depot-ubuntu-24.04"],
						startedAtMs: NOW - 300_000,
						completedAtMs: NOW,
					}),
					job({
						id: 4,
						labels: ["ubuntu-24.04"],
						billed: false,
						startedAtMs: NOW - 300_000,
						completedAtMs: NOW,
					}),
				],
				since,
				NOW,
			),
		).toBe(15);
	});
});
