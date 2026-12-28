import { create } from "@bufbuild/protobuf";
import {
	AccountSchema,
	type Configuration,
	ConfigurationSchema,
	ConnectionSchema,
	type Job,
	type Offer,
	OfferSchema,
	SandboxPricingSchema,
} from "@hobo/ci-core";
import { describe, expect, it } from "vitest";
import { RelayCacheInflightSchema } from "../src/_generated/relay_cache_pb.js";
import type { GithubTransport } from "../src/github.js";
import {
	RELAY_TTL,
	rebuildInflight,
	relayCacheKeys,
	relayJobKey,
	SANDBOX_LAUNCH_FAILED,
} from "../src/relay-cache/index.js";
import { observeLabelJob } from "../src/relay-cache/placement-ledger.js";
import { decodeRecord, encodeRecord } from "../src/relay-cache/records.js";
import { job, NOW, openRelayCache } from "./relay-cache-fixtures.js";

const MINUTE = 60_000;
const DEPOT = "depot-ubuntu-24.04-4";
const BLACKSMITH = "blacksmith-4vcpu-ubuntu-2404";
const SANDBOX_PRICING = create(SandboxPricingSchema, {
	vcpus: 1,
	memoryMb: 2048,
	cpuMicrosPerVcpuHour: 128_000,
	memoryMicrosPerGbHour: 21_200,
	creationMicros: 1,
	egressMicrosPerGb: 150_000,
	maxEgressBytes: 1_000_000,
	proxyMicrosPerGb: 150_000,
	proxyFixedMicros: 1,
	bootstrapFixedMicros: 1,
	networkHeadroomBytes: 1000,
	proxyVmRequired: true,
	proxyVmVcpus: 1,
	proxyVmMemoryMb: 2048,
	proxyVmExtraMs: 120_000,
	proxyVmNetworkBytes: 10_000_000,
	proxyVmNetworkHeadroomBytes: 1000,
	proxyControlMaxCalls: 100,
	proxyControlCallMicros: 1,
	region: "iad1",
	plan: "hobby",
});

function offer(id: string, fields: Partial<Omit<Offer, "$typeName">> = {}) {
	return create(OfferSchema, {
		id,
		provider: "depot",
		providerAccountId: "org",
		runsOn: DEPOT,
		enabled: true,
		backend: "gh-actions",
		priceMicrosPerMinute: 1000,
		budgetMicros: 1_000_000,
		concurrency: 10,
		observedAt: "2026-11-02T00:00:00Z",
		validUntil: "2026-12-31T23:59:59Z",
		sourceUrl: "https://example.test/price",
		bridgeAcknowledged: true,
		...fields,
	});
}

function configured(offers: Offer[], budgetMicros = 1_000_000): Configuration {
	return create(ConfigurationSchema, {
		accounts: [
			create(AccountSchema, {
				id: "hobo-labs",
				budgetMicros,
				maxRuntimeMinutes: 30,
				startupMinutes: 5,
				offers,
			}),
		],
		connections: [
			create(ConnectionSchema, {
				accountId: "hobo-labs",
				repository: "Org/Repo",
				repositoryId: 101,
				installationId: 10,
				runnerGroupId: 1,
				acceptAllMatchingRepositoryJobs: true,
				trustedRepositoryAcknowledged: true,
				bridgeWorkflow: "host.yml",
				dispatcherActorId: 123,
			}),
		],
	});
}

async function relay(
	config: Configuration,
	overrides?: Parameters<typeof openRelayCache>[1],
) {
	const harness = openRelayCache(config, overrides);
	const [account] = config.accounts;
	if (!account) throw new Error("fixture account");
	await harness.store.markHoldsKnown(account.id, NOW);
	const at = () => new Date(harness.clock.now()).toISOString();
	const demand = (id: number, fields: Partial<Omit<Job, "$typeName">> = {}) =>
		Object.assign(job(id), { isolatedRequired: false, ...fields });
	return {
		...harness,
		at,
		reserve: (id: number, fields?: Partial<Omit<Job, "$typeName">>) =>
			harness.store.reserve(
				account,
				demand(id, fields),
				at(),
				harness.config.revision(),
			),
		advance: (minutes: number) => harness.clock.advance(minutes * MINUTE),
		label: (
			id: number,
			status: "queued" | "in_progress" | "completed",
			times: Readonly<{
				label?: string;
				startedAt?: string;
				completedAt?: string;
				publicRepository?: boolean;
			}> = {},
		) =>
			harness.store.observeLabelJob(
				{
					accountId: account.id,
					jobKey: relayJobKey({ repositoryId: 101, jobId: id, runAttempt: 1 }),
					runId: 900,
					labels: [times.label ?? DEPOT],
					status,
					startedAt: times.startedAt,
					completedAt: times.completedAt,
					publicRepository: times.publicRepository ?? false,
				},
				at(),
				harness.config.revision(),
			),
	};
}

describe("work that chose a provider by its label", () => {
	it("holds a slot until it completes", async () => {
		const test = await relay(configured([offer("depot", { concurrency: 1 })]));
		await test.label(50, "queued");
		expect(await test.reserve(1)).toBeUndefined();
		const startedAt = test.at();
		await test.label(50, "in_progress", { startedAt });
		expect(await test.reserve(1)).toBeUndefined();
		test.advance(2);
		await test.label(50, "completed", { startedAt, completedAt: test.at() });
		expect(await test.reserve(1)).toMatchObject({ offerId: "depot" });
	});

	it("spends the cap once, however often its completion is delivered", async () => {
		const test = await relay(
			configured([offer("depot", { budgetMicros: 75_000 })]),
		);
		const startedAt = test.at();
		test.advance(20);
		const done = { startedAt, completedAt: test.at() };
		await test.label(50, "completed", done);
		await test.label(50, "completed", done);
		await test.label(50, "queued");
		expect(await test.reserve(1)).toMatchObject({ reservedPaidMicros: 35_000 });
		await test.label(51, "completed", done);
		expect(await test.reserve(2)).toBeUndefined();
	});

	it("uses the free minutes a later reservation can no longer have", async () => {
		const test = await relay(configured([offer("depot", { freeMinutes: 40 })]));
		await test.label(50, "queued");
		expect(await test.reserve(1)).toMatchObject({
			reservedFreeMinutes: 5,
			reservedPaidMicros: 30_000,
		});
	});

	it("costs nothing on GitHub's runners in a public repository", async () => {
		const test = await relay(
			configured([
				offer("github", {
					provider: "github",
					runsOn: "ubuntu-latest",
					budgetMicros: 35_000,
				}),
			]),
		);
		await test.label(50, "queued", {
			label: "ubuntu-latest",
			publicRepository: true,
		});
		const startedAt = test.at();
		test.advance(5);
		await test.label(50, "completed", {
			label: "ubuntu-latest",
			startedAt,
			completedAt: test.at(),
			publicRepository: true,
		});
		expect(await test.store.placementLeases("hobo-labs")).toMatchObject([
			{ paidMicros: 0, billedFreeMinutes: 0 },
		]);
		expect(await test.reserve(1)).toMatchObject({ offerId: "github" });
	});

	it("is not counted again a day later, when the provider's own bill includes it", async () => {
		const test = await relay(
			configured([offer("depot", { budgetMicros: 55_000 })]),
			{
				usage: {
					observed: async () =>
						new Map([
							[
								"depot",
								{
									coveredThrough: "2026-11-01T00:00:00.000Z",
									monthSpentMicros: 20_000,
								},
							],
						]),
				},
			},
		);
		const startedAt = test.at();
		test.advance(20);
		await test.label(50, "completed", { startedAt, completedAt: test.at() });
		expect(await test.reserve(1)).toBeUndefined();
		test.advance(25 * 60);
		expect(await test.reserve(2)).toMatchObject({ offerId: "depot" });
	});

	it("does not take a slot back from a lease that was there first", async () => {
		const test = await relay(configured([offer("depot", { concurrency: 1 })]));
		const lease = await test.reserve(1);
		if (!lease) throw new Error("reservation");
		test.advance(1);
		await test.label(50, "queued");
		expect(
			await test.store.placementLeases("hobo-labs", lease.createdAt),
		).toHaveLength(1);
		expect(await test.store.placementLeases("hobo-labs")).toHaveLength(2);
	});

	it("holds nothing for a job that was cancelled before a slow delivery said it was queued", async () => {
		const test = await relay(configured([offer("depot", { concurrency: 1 })]));
		await test.label(50, "completed", { completedAt: test.at() });
		await test.label(50, "queued");
		expect(await test.reserve(1)).toMatchObject({ offerId: "depot" });
	});

	it("frees a slot whose completion never arrived after a day", async () => {
		const test = await relay(configured([offer("depot", { concurrency: 1 })]));
		await test.label(50, "queued");
		test.advance(24 * 60 + 1);
		expect(await test.reserve(1)).toMatchObject({ offerId: "depot" });
	});
});

describe("finished leases", () => {
	it("stay on the cap after they leave the index", async () => {
		const test = await relay(
			configured([offer("depot", { budgetMicros: 60_000 })]),
		);
		const lease = await test.reserve(1);
		if (!lease) throw new Error("reservation");
		test.advance(30);
		await test.store.settle(lease.id, 0, 30, test.at());
		expect(await test.reserve(2)).toBeUndefined();
	});
});

describe("an offer ID reused across configurations", () => {
	it.each([
		{ provider: "depot", providerAccountId: "org-b", runsOn: DEPOT },
		{ provider: "blacksmith", providerAccountId: "org", runsOn: BLACKSMITH },
	])(
		"keeps the same hour's usage separate for $provider on $providerAccountId",
		async ({ provider, providerAccountId, runsOn }) => {
			const test = await relay(configured([offer("host")]));
			const first = test.at();
			test.advance(10);
			await test.label(50, "completed", {
				startedAt: first,
				completedAt: test.at(),
			});
			test.config.set(
				configured([
					offer("host", {
						provider,
						providerAccountId,
						runsOn,
						budgetMicros: 40_000,
					}),
				]),
			);
			const second = test.at();
			test.advance(10);
			await test.label(51, "completed", {
				label: runsOn,
				startedAt: second,
				completedAt: test.at(),
			});
			expect(await test.store.placementLeases("hobo-labs")).toMatchObject([
				{ provider: "depot", providerAccountId: "org", paidMicros: 10_000 },
				{ provider, providerAccountId, paidMicros: 10_000 },
			]);
			expect(await test.reserve(1)).toBeUndefined();
		},
	);

	it("credits a provider report only against that payer, even after a rename", async () => {
		const test = await relay(configured([offer("host")]), {
			usage: {
				observed: async ({ offers }) =>
					new Map(
						offers.map(({ id }) => [
							id,
							{
								coveredThrough: "2026-11-01T00:00:00.000Z",
								monthSpentMicros: 10_000,
							},
						]),
					),
			},
		});
		const startedAt = test.at();
		test.advance(10);
		await test.label(50, "completed", { startedAt, completedAt: test.at() });
		test.advance(25 * 60);
		test.config.set(
			configured([offer("host", { providerAccountId: "org-b" })]),
		);
		expect(await test.store.placementLeases("hobo-labs")).toMatchObject([
			{ providerAccountId: "org", paidMicros: 10_000 },
		]);
		test.config.set(configured([offer("renamed")]));
		expect(await test.store.placementLeases("hobo-labs")).toMatchObject([
			{ providerAccountId: "org", paidMicros: 0 },
		]);
	});

	it.each([
		{
			change: "renamed payer",
			offers: [offer("host", { providerAccountId: "org-b" })],
		},
		{ change: "removed offer", offers: [] },
		{
			change: "new rate",
			offers: [offer("host", { priceMicrosPerMinute: 5000 })],
		},
	])(
		"uses the original price and free minutes after a $change",
		async ({ offers }) => {
			const test = await relay(configured([offer("host", { freeMinutes: 3 })]));
			const startedAt = test.at();
			await test.label(50, "in_progress", { startedAt });
			test.config.set(configured(offers));
			test.advance(10);
			const done = { startedAt, completedAt: test.at() };
			await test.label(50, "completed", done);
			await test.label(50, "completed", done);
			expect(await test.store.placementLeases("hobo-labs")).toMatchObject([
				{
					providerAccountId: "org",
					reservedPaidMicros: 0,
					billedFreeMinutes: 3,
					paidMicros: 7000,
				},
			]);
		},
	);

	it("does not charge a late completion to the payer who replaced an expired hold", async () => {
		const test = await relay(configured([offer("host")]));
		const startedAt = test.at();
		await test.label(50, "in_progress", { startedAt });
		test.advance(10);
		const completedAt = test.at();
		test.config.set(
			configured([offer("host", { providerAccountId: "org-b" })]),
		);
		test.advance(24 * 60);
		await test.label(51, "queued");
		await test.label(50, "completed", { startedAt, completedAt });
		expect(
			(await test.store.placementLeases("hobo-labs")).filter(
				(lease) => lease.state === "completed",
			),
		).toMatchObject([{ providerAccountId: "org", paidMicros: 10_000 }]);
	});

	it("archives the original payer when a full index evicts a hold", async () => {
		const test = await relay(configured([offer("host")]));
		const startedAt = test.at();
		await test.label(50, "in_progress", { startedAt });
		const key = relayCacheKeys("test").inflight("hobo-labs");
		const slot = await test.state.get(key);
		if (!slot) throw new Error("missing fixture index");
		const record = decodeRecord(RelayCacheInflightSchema, slot.value);
		const [hold] = record.labelHolds;
		if (!hold) throw new Error("missing fixture hold");
		for (let id = 51; id < 1050; id++)
			record.labelHolds.push({
				...hold,
				jobKey: relayJobKey({ repositoryId: 101, jobId: id, runAttempt: 1 }),
			});
		await test.state.compareAndSet(
			key,
			slot.version,
			encodeRecord(RelayCacheInflightSchema, record),
			RELAY_TTL.usage,
		);
		test.config.set(
			configured([offer("host", { providerAccountId: "org-b" })]),
		);
		test.advance(10);
		await test.label(1050, "queued");
		const evicted = await test.state.get(key);
		if (!evicted) throw new Error("missing updated index");
		expect(
			decodeRecord(RelayCacheInflightSchema, evicted.value).labelHolds.some(
				(row) => row.jobKey === hold.jobKey,
			),
		).toBe(false);
		await test.label(50, "completed", { startedAt, completedAt: test.at() });
		expect(
			(await test.store.placementLeases("hobo-labs")).filter(
				(lease) => lease.state === "completed",
			),
		).toMatchObject([{ providerAccountId: "org", paidMicros: 10_000 }]);
	});

	it("does not spend reserved free minutes that expired before completion", async () => {
		const test = await relay(
			configured([
				offer("host", { freeMinutes: 3, validUntil: "2026-11-02T13:00:00Z" }),
			]),
		);
		const startedAt = test.at();
		await test.label(50, "in_progress", { startedAt });
		test.advance(61);
		await test.label(50, "completed", { startedAt, completedAt: test.at() });
		expect(await test.store.placementLeases("hobo-labs")).toMatchObject([
			{ providerAccountId: "org", billedFreeMinutes: 0, paidMicros: 61_000 },
		]);
	});

	it("settles a job under its original payer when only the offer ID changes", async () => {
		const test = await relay(configured([offer("host")]));
		const startedAt = test.at();
		await test.label(50, "queued");
		test.config.set(configured([offer("renamed")]));
		test.advance(10);
		await test.label(50, "completed", { startedAt, completedAt: test.at() });
		expect(await test.store.placementLeases("hobo-labs")).toMatchObject([
			{ providerAccountId: "org", reservedPaidMicros: 0, paidMicros: 10_000 },
		]);
	});
});

describe("the monthly spend", () => {
	it("starts again when the month turns, with nothing else finishing", async () => {
		const test = await relay(
			configured([offer("depot", { budgetMicros: 40_000 })]),
		);
		const startedAt = test.at();
		test.advance(20);
		await test.label(50, "completed", { startedAt, completedAt: test.at() });
		expect(await test.reserve(1)).toBeUndefined();
		test.advance(29 * 24 * 60);
		expect(await test.reserve(2)).toMatchObject({ offerId: "depot" });
	});

	it("is not lowered by another account's bill for an offer of the same name", async () => {
		const config = configured([offer("depot", { budgetMicros: 40_000 })]);
		config.accounts.push(
			create(AccountSchema, {
				id: "other",
				budgetMicros: 1_000_000,
				maxRuntimeMinutes: 30,
				startupMinutes: 5,
				offers: [offer("depot", { providerAccountId: "other-org" })],
			}),
		);
		const test = await relay(config, {
			usage: {
				observed: async ({ id }) =>
					new Map([
						[
							"depot",
							{
								coveredThrough: "2026-11-01T00:00:00.000Z",
								monthSpentMicros: id === "other" ? 500_000 : 0,
							},
						],
					]),
			},
		});
		const startedAt = test.at();
		test.advance(20);
		await test.label(50, "completed", { startedAt, completedAt: test.at() });
		test.advance(25 * 60);
		expect(await test.reserve(1)).toBeUndefined();
	});

	it("keeps local usage while the bill is behind the configured spend", async () => {
		const test = await relay(
			configured([
				offer("depot", { budgetMicros: 100_000, spentMicros: 50_000 }),
			]),
			{
				usage: {
					observed: async () =>
						new Map([
							[
								"depot",
								{
									coveredThrough: "2026-11-01T00:00:00.000Z",
									monthSpentMicros: 30_000,
								},
							],
						]),
				},
			},
		);
		const startedAt = test.at();
		test.advance(20);
		await test.label(50, "completed", { startedAt, completedAt: test.at() });
		test.advance(25 * 60);
		expect(await test.reserve(1)).toBeUndefined();
	});
});

describe("what a label job is charged", () => {
	it("includes GitHub's larger runners in a public repository", async () => {
		const large = "ubuntu-24.04-16core";
		const test = await relay(
			configured([
				offer("github", {
					provider: "github",
					runsOn: large,
					budgetMicros: 35_000,
				}),
			]),
		);
		await test.label(50, "queued", { label: large, publicRepository: true });
		expect(await test.store.placementLeases("hobo-labs")).toMatchObject([
			{ reservedPaidMicros: 35_000 },
		]);
	});

	it("uses the rate in force and no free minutes when the reported period is too short", async () => {
		const test = await relay(
			configured([
				offer("depot", {
					priceMicrosPerMinute: 0,
					freeMinutes: 500,
					commercialTerms: {
						rates: [
							{
								effectiveFrom: "2026-11-01T00:00:00Z",
								priceMicrosPerMinute: 8000,
							},
						],
						externalUsage: {
							freeMinutes: 0,
							paidMicros: 0,
							periodStart: "2026-11-01T00:00:00Z",
							periodEnd: "2026-11-02T00:10:00Z",
						},
					},
				}),
			]),
		);
		await test.label(50, "queued");
		expect(await test.store.placementLeases("hobo-labs")).toMatchObject([
			{ reservedPaidMicros: 280_000, reservedFreeMinutes: 0 },
		]);
	});

	it("is not charged again by a repeated delivery on a busy account", async () => {
		const test = await relay(configured([offer("depot")]));
		const startedAt = test.at();
		test.advance(10);
		const times = { startedAt, completedAt: test.at() };
		for (let id = 1; id <= 501; id += 1)
			await test.label(id, "completed", times);
		const paid = async () =>
			(await test.store.placementLeases("hobo-labs")).reduce(
				(sum, lease) => sum + lease.paidMicros,
				0,
			);
		const once = await paid();
		test.advance(24 * 60);
		await test.label(1, "completed", times);
		expect(await paid()).toBe(once);
	});

	it.each([
		{ reading: "offer", lastLabel: DEPOT, expected: 20_000 },
		{ reading: "offer", lastLabel: BLACKSMITH, expected: 10_000 },
		{ reading: "account", lastLabel: BLACKSMITH, expected: 10_000 },
	])(
		"keeps usage from before an $reading reading apart when $lastLabel settles later",
		async ({ reading, lastLabel, expected }) => {
			const config = configured([
				offer("depot"),
				offer("blacksmith", {
					provider: "blacksmith",
					providerAccountId: "org-b",
					runsOn: BLACKSMITH,
				}),
			]);
			const [account] = config.accounts;
			const [depot] = account?.offers ?? [];
			if (!account || !depot) throw new Error("fixture offer");
			const test = await relay(config);
			const run = async (id: number, label = DEPOT) => {
				const startedAt = test.at();
				test.advance(10);
				await test.label(id, "completed", {
					label,
					startedAt,
					completedAt: test.at(),
				});
			};
			await run(50);
			test.advance(60);
			const readAt = test.at();
			if (reading === "offer") depot.observedAt = readAt;
			else account.usageObservedAt = readAt;
			test.advance(60);
			await run(51);
			test.advance(3 * 24 * 60);
			await run(52, lastLabel);
			const counted = (await test.store.placementLeases("hobo-labs"))
				.filter(
					({ offerId, usageCompletedAt }) =>
						offerId === "depot" &&
						Date.parse(usageCompletedAt) >= Date.parse(readAt),
				)
				.reduce((sum, { paidMicros }) => sum + paidMicros, 0);
			expect(counted).toBe(expected);
		},
	);
});

describe("provider health", () => {
	const pair = () =>
		configured([
			offer("depot", { priceMicrosPerMinute: 1 }),
			offer("blacksmith", {
				provider: "blacksmith",
				providerAccountId: "org-b",
				runsOn: BLACKSMITH,
			}),
		]);

	it("excludes a provider after failed launches, tries it once, and readmits it", async () => {
		const test = await relay(pair());
		for (const id of [1, 2, 3]) {
			const lease = await test.reserve(id);
			expect(lease?.offerId).toBe("depot");
			for (const [from, to] of [
				["reserved", "dispatching"],
				["dispatching", "dispatched"],
				["dispatched", "uncertain"],
			] as const)
				await test.store.transition(
					lease?.id ?? "",
					[from],
					(entry) => {
						entry.state = to;
					},
					to === "uncertain" ? "ci.LeaseUncertain" : "ci.DispatchRequested",
					test.at(),
				);
		}
		expect((await test.reserve(4))?.offerId).toBe("blacksmith");
		test.advance(11);
		const trial = await test.reserve(5);
		expect(trial?.offerId).toBe("depot");
		expect((await test.reserve(6))?.offerId).toBe("blacksmith");
		await test.store.transition(
			trial?.id ?? "",
			["reserved"],
			(entry) => {
				entry.state = "dispatching";
			},
			"ci.DispatchRequested",
			test.at(),
		);
		await test.store.transition(
			trial?.id ?? "",
			["dispatching"],
			(entry) => {
				entry.state = "running";
			},
			"ci.LeaseRunning",
			test.at(),
		);
		expect((await test.reserve(7))?.offerId).toBe("depot");
	});

	it("counts label jobs nobody picks up, for offers and for provider routes", async () => {
		const test = await relay(pair());
		for (const id of [51, 52, 53]) await test.label(id, "queued");
		test.advance(15);
		expect((await test.reserve(1))?.offerId).toBe("blacksmith");
		const standing = await test.store.providerStanding.standing("hobo-labs");
		expect(standing("depot", DEPOT)?.reason).toBe("provider_unhealthy");
		expect(standing("blacksmith", BLACKSMITH)).toBeUndefined();
	});

	it("counts overdue launches and label jobs in the order they were due", async () => {
		const test = await relay(pair());
		const lease = await test.reserve(1);
		await test.label(51, "queued");
		test.advance(1);
		await test.store.transition(
			lease?.id ?? "",
			["reserved"],
			(entry) => {
				entry.state = "dispatching";
			},
			"ci.DispatchRequested",
			test.at(),
		);
		test.advance(1);
		await test.label(52, "queued");
		test.advance(13);
		expect((await test.reserve(2))?.offerId).toBe("blacksmith");
	});

	it("remembers a host that never started after its lease is gone", async () => {
		const test = await relay(pair());
		for (const id of [1, 2, 3]) {
			const lease = await test.reserve(id);
			expect(lease?.offerId).toBe("depot");
			for (const [from, to] of [
				["reserved", "dispatching"],
				["dispatching", "cancelled"],
			] as const) {
				await test.store.transition(
					lease?.id ?? "",
					[from],
					(entry) => {
						entry.state = to;
					},
					to === "cancelled" ? "ci.LeaseCancelled" : "ci.DispatchRequested",
					test.at(),
				);
				if (to === "dispatching") test.advance(13);
			}
		}
		const standing = await test.store.providerStanding.standing("hobo-labs");
		expect(standing("depot", DEPOT)?.reason).toBe("provider_unhealthy");
	});

	it.each([
		{
			cause: "GitHub refused the dispatch call",
			sandbox: false,
			type: "ci.LeaseUncertain",
			reason: undefined,
			minutesLater: 13,
		},
		{
			cause: "the relay stopped a Sandbox launch",
			sandbox: true,
			type: "ci.LeaseUncertain",
			reason: undefined,
			minutesLater: 13,
		},
		{
			cause: "the Sandbox provider failed",
			sandbox: true,
			type: SANDBOX_LAUNCH_FAILED,
			reason: "provider_unhealthy",
			minutesLater: 1,
		},
	])(
		"reads $reason when $cause",
		async ({ sandbox, type, reason, minutesLater }) => {
			const launched = sandbox
				? offer("sandbox", {
						provider: "vercel",
						backend: "sandbox",
						runsOn: "sandbox",
						priceMicrosPerMinute: 0,
						sandboxPricing: SANDBOX_PRICING,
					})
				: offer("depot");
			const test = await relay(configured([launched]));
			for (const id of [1, 2, 3]) {
				const lease = await test.reserve(id, { isolatedRequired: sandbox });
				expect(lease?.offerId).toBe(launched.id);
				for (const [from, to] of [
					["reserved", "dispatching"],
					["dispatching", "uncertain"],
				] as const)
					await test.store.transition(
						lease?.id ?? "",
						[from],
						(entry) => {
							entry.state = to;
						},
						to === "uncertain" ? type : "ci.DispatchRequested",
						test.at(),
					);
			}
			test.advance(minutesLater);
			const standing = await test.store.providerStanding.standing("hobo-labs");
			expect(standing(launched.provider, launched.runsOn)?.reason).toBe(reason);
		},
	);

	it("does not blame a provider whose host was already running", async () => {
		const test = await relay(pair());
		for (const id of [1, 2, 3]) {
			const lease = await test.reserve(id);
			for (const [from, to] of [
				["reserved", "dispatching"],
				["dispatching", "dispatched"],
				["dispatched", "claiming"],
				["claiming", "uncertain"],
			] as const)
				await test.store.transition(
					lease?.id ?? "",
					[from],
					(entry) => {
						entry.state = to;
					},
					"ci.LeaseUncertain",
					test.at(),
				);
		}
		expect((await test.reserve(4))?.offerId).toBe("depot");
	});

	it("takes a miss back when the start was only delivered late", async () => {
		const test = await relay(pair());
		const queuedAt = test.at();
		for (const id of [51, 52, 53]) await test.label(id, "queued");
		test.advance(13);
		expect((await test.reserve(1))?.offerId).toBe("blacksmith");
		await test.label(51, "in_progress", { startedAt: queuedAt });
		expect((await test.reserve(2))?.offerId).toBe("depot");
	});

	it("does not blame a provider for jobs it was never asked to run", async () => {
		const test = await relay(pair());
		test.advance(60);
		for (const id of [51, 52, 53])
			await test.label(id, "completed", { completedAt: test.at() });
		const standing = await test.store.providerStanding.standing("hobo-labs");
		expect(standing("depot", DEPOT)).toBeUndefined();
	});

	it("follows a provider whose labels name the run", async () => {
		const test = await relay(configured([]));
		for (const id of [51, 52, 53])
			await test.label(id, "queued", {
				label: `runs-on=${id}/runner=2cpu-linux-x64`,
			});
		test.advance(13);
		const standing = await test.store.providerStanding.standing("hobo-labs");
		expect(standing("runs-on", "runs-on-2cpu-linux-x64")?.reason).toBe(
			"provider_unhealthy",
		);
	});

	it("follows a provider the account has no offer for", async () => {
		const test = await relay(configured([]));
		for (const id of [51, 52, 53]) await test.label(id, "queued");
		test.advance(15);
		const standing = await test.store.providerStanding.standing("hobo-labs");
		expect(standing("depot", DEPOT)?.reason).toBe("provider_unhealthy");
	});
});

describe("machine size", () => {
	it("passes over a machine smaller than the job", async () => {
		const small = offer("small", {
			provider: "github",
			runsOn: "ubuntu-latest",
			priceMicrosPerMinute: 1,
		});
		const test = await relay(
			configured([small, offer("large", { runsOn: "depot-ubuntu-24.04-8" })]),
		);
		expect((await test.reserve(1))?.offerId).toBe("small");
		expect((await test.reserve(2, { vcpus: 8 }))?.offerId).toBe("large");
	});
});

describe("a job asking which provider's label to use", () => {
	const ask = async (test: Awaited<ReturnType<typeof relay>>) => {
		const standing = await test.store.providerStanding.standing("hobo-labs");
		return standing("depot", DEPOT)?.reason;
	};

	it("is refused a provider whose slots label work already fills", async () => {
		const test = await relay(configured([offer("depot", { concurrency: 1 })]));
		expect(await ask(test)).toBeUndefined();
		await test.label(50, "queued");
		expect(await ask(test)).toBe("offer_full");
		await test.label(50, "completed", {
			startedAt: test.at(),
			completedAt: test.at(),
		});
		expect(await ask(test)).toBeUndefined();
	});

	it("is refused a provider whose budget label work already holds", async () => {
		const test = await relay(
			configured([offer("depot", { budgetMicros: 40_000 })]),
		);
		expect(await ask(test)).toBeUndefined();
		await test.label(50, "queued");
		expect(await ask(test)).toBe("budget_limit");
	});

	it("is refused a priced provider until lost holds are known again", async () => {
		const test = await relay(configured([offer("depot")]));
		test.flush();
		expect(await ask(test)).toBe("budget_limit");
	});

	it("is answered under a policy that asks for a provider-enforced limit", async () => {
		const config = configured([offer("depot")]);
		const [account] = config.accounts;
		if (!account) throw new Error("fixture account");
		account.budgetPolicy = {
			schemaVersion: "hobo.budget-policy/v1",
			tenantId: "tenant",
			budgetId: "ci",
			periodId: "period",
			revision: "r1",
			workloads: ["ci"],
			currency: "USD",
			limitMicros: 1_000_000,
			objective: "min-cost",
			enforcement: "strict",
			periodKind: "manual",
			constraints: [
				{ key: "ci.attempts", workload: "ci", unit: "count", maximum: 3 },
			],
		};
		const test = await relay(config);
		const standing = await test.store.providerStanding.standing("hobo-labs");
		expect(standing("depot", DEPOT)).toBeUndefined();
	});

	it("is not capped where the owner set no offer for the label", async () => {
		const test = await relay(configured([]));
		await test.label(50, "queued");
		expect(await ask(test)).toBeUndefined();
	});
});

describe("rebuild after the cache is lost", () => {
	it.each([
		{ actor: { id: 123 }, title: "the relay's own host run", held: 0 },
		{ actor: { id: 7 }, title: "a run that only copies its title", held: 1 },
	])("finds $held label jobs in $title", async ({ actor, held }) => {
		const test = await relay(configured([offer("depot")]));
		test.flush();
		const transport: GithubTransport = {
			request: async (_installation, path) =>
				Response.json(
					path.includes("/actions/runs?status=queued")
						? {
								workflow_runs: [
									{
										id: 900,
										display_title: `HoBo lease ${"a".repeat(36)}`,
										event: "workflow_dispatch",
										path: ".github/workflows/host.yml@refs/heads/main",
										actor,
									},
								],
							}
						: path.includes("/actions/runs?")
							? { workflow_runs: [] }
							: {
									jobs: [
										{ id: 50, run_id: 900, status: "queued", labels: [DEPOT] },
									],
								},
				),
		};
		const unused = async () => undefined;
		await rebuildInflight(
			test.store,
			{ job: unused, bridgeRun: unused, runner: unused, sandbox: unused },
			transport,
			NOW,
		);
		expect(await test.store.pendingJobs()).toEqual([]);
		expect(await test.store.placementLeases("hobo-labs")).toHaveLength(held);
	});

	it("restores label work before priced offers reopen", async () => {
		const test = await relay(configured([offer("depot", { concurrency: 1 })]));
		test.flush();
		const transport: GithubTransport = {
			request: async (_installation, path) =>
				Response.json(
					path.includes("/actions/runs?status=in_progress")
						? { workflow_runs: [{ id: 900, display_title: "Build" }] }
						: path.includes("/actions/runs?")
							? { workflow_runs: [] }
							: {
									jobs: [
										{
											id: 50,
											run_id: 900,
											status: "in_progress",
											labels: [DEPOT],
											runner_name: "depot-1",
											created_at: NOW,
											started_at: NOW,
										},
									],
								},
				),
		};
		const unused = () => Promise.reject(new Error("no lease to discover"));
		await rebuildInflight(
			test.store,
			{ job: unused, bridgeRun: unused, runner: unused, sandbox: unused },
			transport,
			NOW,
		);
		expect(await test.store.accountsAwaitingRebuild()).toEqual([]);
		expect(await test.reserve(1)).toBeUndefined();
	});
});

it.each([
	{ kind: "an immediate repeat", id: 1, delay: 0, more: 0 },
	{ kind: "a delayed first delivery", id: 502, delay: 65, more: 10_000 },
])("accounts for $kind after 501 label jobs", async ({ id, delay, more }) => {
	const test = await relay(configured([offer("depot")]));
	const startedAt = test.at();
	test.advance(10);
	const times = { startedAt, completedAt: test.at() };
	for (let n = 1; n <= 501; n += 1) await test.label(n, "completed", times);
	test.advance(delay);
	await Promise.all([
		test.label(id, "completed", times),
		test.label(id, "completed", times),
	]);
	const leases = await test.store.placementLeases("hobo-labs");
	expect(leases.reduce((sum, lease) => sum + lease.paidMicros, 0)).toBe(
		5_010_000 + more,
	);
});

it("does not bring an evicted cancellation back into the queue", async () => {
	const test = await relay(configured([offer("depot")]));
	for (let n = 1; n <= 501; n += 1)
		await test.label(n, "completed", { completedAt: test.at() });
	await test.label(1, "queued");
	expect(await test.store.placementLeases("hobo-labs")).toEqual([]);
});

it("keeps distinct lease IDs for two payers that finish at the same time", async () => {
	const test = await relay(configured([offer("host")]));
	const startedAt = test.at();
	test.advance(10);
	const times = { startedAt, completedAt: test.at() };
	await test.label(1, "completed", times);
	test.config.set(configured([offer("host", { providerAccountId: "org-b" })]));
	await test.label(2, "completed", times);
	const leases = await test.store.placementLeases("hobo-labs");
	expect(new Set(leases.map(({ id }) => id)).size).toBe(2);
});

it("closes an unpriced hold without settling and retries only under its original payer", async () => {
	const original = configured([offer("host")]);
	const test = await relay(original);
	const startedAt = test.at();
	await test.label(50, "in_progress", { startedAt });
	const key = relayCacheKeys("test").inflight("hobo-labs");
	const index = async () => {
		const slot = await test.state.get(key);
		if (!slot) throw new Error("missing fixture index");
		return { slot, record: decodeRecord(RelayCacheInflightSchema, slot.value) };
	};
	const { slot, record } = await index();
	const [hold] = record.labelHolds;
	if (!hold) throw new Error("missing fixture hold");
	delete hold.priceMicrosPerMinute;
	await test.state.compareAndSet(
		key,
		slot.version,
		encodeRecord(RelayCacheInflightSchema, record),
		RELAY_TTL.usage,
	);
	test.config.set(
		configured([offer("host", { providerAccountId: "replacement" })]),
	);
	test.advance(3);
	const done = { startedAt, completedAt: test.at() };
	await test.label(50, "completed", done);
	await test.label(50, "queued");
	await test.label(50, "in_progress", { startedAt });
	await test.label(50, "completed", done);
	expect((await index()).record).toMatchObject({
		closedLabelJobs: [hold.jobKey],
		settledLabelJobs: [],
		usage: [],
		labelHolds: [{ jobKey: hold.jobKey, providerAccountId: "org" }],
	});
	await test.label(50, "completed", { completedAt: test.at() });
	expect(await test.store.placementLeases("hobo-labs")).toMatchObject([
		{ state: "uncertain", providerAccountId: "org", reservedPaidMicros: 35000 },
	]);
	test.advance(24 * 60);
	expect(await test.store.placementLeases("hobo-labs")).toEqual([]);
	test.config.set(original);
	await Promise.all([
		test.label(50, "completed", done),
		test.label(50, "completed", done),
	]);
	expect((await index()).record).toMatchObject({
		closedLabelJobs: [hold.jobKey],
		settledLabelJobs: [hold.jobKey],
		usage: [{ providerAccountId: "org", billedMinutes: 3, paidMicros: 3000 }],
		labelHolds: [],
	});
});

it.each([true, false])(
	"checks all four-event public Jog histories with configured payer %s",
	(priced) => {
		const jog = offer("jog", { provider: "jog", runsOn: "jog" });
		const [account] = configured(priced ? [jog] : []).accounts;
		if (!account) throw new Error("missing fixture account");
		const jobKey = relayJobKey({ repositoryId: 101, jobId: 50, runAttempt: 1 });
		const end = new Date(Date.parse(NOW) + MINUTE).toISOString();
		const events = ["queued", "in_progress", "cancel", "completed"] as const;
		for (let trace = 0; trace < events.length ** 4; trace++) {
			let record = create(RelayCacheInflightSchema, { accountId: account.id });
			let closed = false;
			let billed = false;
			for (let step = 0; step < 4; step++) {
				const event =
					events[Math.floor(trace / events.length ** step) % events.length];
				if (!event) throw new Error("missing fixture event");
				const status = event === "cancel" ? "completed" : event;
				const accepted = observeLabelJob(
					record,
					account,
					{
						accountId: account.id,
						jobKey,
						runId: 900,
						labels: ["jog"],
						status,
						startedAt:
							event === "in_progress" || event === "completed"
								? NOW
								: undefined,
						completedAt: status === "completed" ? end : undefined,
						publicRepository: true,
					},
					end,
				);
				if (billed || (closed && status !== "completed"))
					expect(accepted).toBe(false);
				closed ||= status === "completed";
				billed ||= priced && event === "completed";
				record = decodeRecord(
					RelayCacheInflightSchema,
					encodeRecord(RelayCacheInflightSchema, record),
				);
				expect(record.labelHolds.length).toBe(Number(!closed));
				expect(record.closedLabelJobs).toEqual(closed ? [jobKey] : []);
				expect(record.settledLabelJobs).toEqual(billed ? [jobKey] : []);
				expect(record.usage.length).toBe(Number(billed));
				if (billed)
					expect(record.usage[0]).toMatchObject({
						provider: "jog",
						billedMinutes: 1,
						paidMicros: 1000,
					});
			}
		}
	},
);
