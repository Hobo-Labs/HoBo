import { create } from "@bufbuild/protobuf";
import {
	AccountSchema,
	OfferSchema,
	SandboxAllowanceSchema,
} from "@hobo/ci-core";
import { describe, expect, it, vi } from "vitest";
import { withProviderUsage } from "../src/relay-cache/provider-usage.js";

const COVERED = "2026-11-17T08:00:00.000Z";
const THIS_MONTH = "2026-11-02T00:00:00Z";
const LAST_MONTH = "2026-10-20T00:00:00Z";

function configured(
	offers: Parameters<typeof create<typeof OfferSchema>>[1][],
	account: Parameters<typeof create<typeof AccountSchema>>[1] = {},
) {
	return create(AccountSchema, {
		id: "acct",
		...account,
		offers: offers.map((offer) =>
			create(OfferSchema, {
				enabled: true,
				observedAt: THIS_MONTH,
				validUntil: "2026-12-31T00:00:00Z",
				priceMicrosPerMinute: 1000,
				...offer,
			}),
		),
	});
}

function enabledIn(account: ReturnType<typeof configured>) {
	return new Set(
		account.offers.filter((offer) => offer.enabled).map((offer) => offer.id),
	);
}

function measured(
	account: ReturnType<typeof configured>,
	spend: Readonly<Record<string, number>>,
	coveredThrough: Readonly<Record<string, string>> = {},
) {
	return withProviderUsage(
		account,
		{
			observed: async () =>
				new Map(
					Object.entries(spend).map(([id, monthSpentMicros]) => [
						id,
						{ monthSpentMicros, coveredThrough: coveredThrough[id] ?? COVERED },
					]),
				),
		},
		enabledIn(account),
	);
}

describe("measured provider spend", () => {
	it("keeps the configured account when nothing is measured", async () => {
		const account = configured([{ id: "a", spentMicros: 5 }]);
		const none = [undefined, new Map()];
		for (const reading of none)
			expect(
				await withProviderUsage(
					account,
					{ observed: async () => reading },
					enabledIn(account),
				),
			).toBe(account);
	});

	it("keeps the configured account and reports it when the read fails", async () => {
		const account = configured([{ id: "a", spentMicros: 5 }]);
		const onUnavailable = vi.fn();
		const failing = {
			observed: () => Promise.reject(new Error("cache timeout")),
		};
		expect(
			await withProviderUsage(
				account,
				failing,
				enabledIn(account),
				onUnavailable,
			),
		).toBe(account);
		expect(onUnavailable).toHaveBeenCalledOnce();
	});

	it("dates measured spend by what it covers and leaves the source untouched", async () => {
		const account = configured([{ id: "a", spentMicros: 5 }]);
		expect(await measured(account, { a: 70 })).toMatchObject({
			spentMicros: 70,
			usageObservedAt: COVERED,
			offers: [{ spentMicros: 70, observedAt: COVERED }],
		});
		expect(account.offers[0]?.spentMicros).toBe(5);
	});

	it.each([
		{ rate: { priceMicrosPerMinute: 1000 }, usageObservedAt: "" },
		{
			rate: { priceMicrosPerMinute: 0, platformFeeMicrosPerMinute: 1 },
			usageObservedAt: "",
		},
		{ rate: { priceMicrosPerMinute: 0 }, usageObservedAt: COVERED },
		{
			rate: { priceMicrosPerMinute: 1000, discountBps: 10_000 },
			usageObservedAt: COVERED,
		},
	])(
		"dates the account past an unmeasured offer only when its rate $rate is free",
		async ({ rate, usageObservedAt }) => {
			const account = configured([
				{ id: "a" },
				{
					id: "b",
					priceMicrosPerMinute: 0,
					commercialTerms: {
						rates: [{ effectiveFrom: THIS_MONTH, ...rate }],
					},
				},
			]);
			expect(await measured(account, { a: 70 })).toMatchObject({
				spentMicros: 70,
				usageObservedAt,
			});
		},
	);

	it("never lowers a figure recorded this month", async () => {
		const account = configured([{ id: "a", spentMicros: 90 }], {
			spentMicros: 120,
			usageObservedAt: THIS_MONTH,
		});
		expect(await measured(account, { a: 70 })).toMatchObject({
			spentMicros: 120,
			usageObservedAt: THIS_MONTH,
			offers: [{ spentMicros: 90, observedAt: THIS_MONTH }],
		});
	});

	it("replaces last month's figures, also with a measured zero", async () => {
		const account = configured(
			[{ id: "a", spentMicros: 90, observedAt: LAST_MONTH }],
			{ spentMicros: 120, usageObservedAt: LAST_MONTH },
		);
		for (const spentMicros of [7, 0])
			expect(await measured(account, { a: spentMicros })).toMatchObject({
				spentMicros,
				usageObservedAt: COVERED,
				offers: [{ spentMicros, observedAt: COVERED }],
			});
	});

	it("ignores a reading from a month before the configured figure", async () => {
		const account = configured([{ id: "a", spentMicros: 0 }], {
			usageObservedAt: THIS_MONTH,
		});
		expect(await measured(account, { a: 500 }, { a: LAST_MONTH })).toEqual(
			account,
		);
	});

	it("keeps configured spend for an unmeasured offer and the account's watermark", async () => {
		const account = configured(
			[
				{ id: "a", spentMicros: 5 },
				{ id: "b", spentMicros: 40 },
				{ id: "free", priceMicrosPerMinute: 0 },
			],
			{ usageObservedAt: THIS_MONTH },
		);
		expect(await measured(account, { a: 70 })).toMatchObject({
			spentMicros: 110,
			usageObservedAt: THIS_MONTH,
			offers: [
				{ spentMicros: 70 },
				{ spentMicros: 40, observedAt: THIS_MONTH },
				{ spentMicros: 0 },
			],
		});
	});

	it("starts a new month although a disabled offer has no reading", async () => {
		const account = configured(
			[
				{ id: "a", spentMicros: 80, observedAt: LAST_MONTH },
				{
					id: "off",
					enabled: false,
					spentMicros: 40,
					observedAt: LAST_MONTH,
				},
			],
			{ spentMicros: 120, usageObservedAt: LAST_MONTH },
		);
		expect(await measured(account, { a: 7 })).toMatchObject({
			spentMicros: 7,
			usageObservedAt: COVERED,
		});
	});

	it("counts what a disabled offer cost this month", async () => {
		const account = configured(
			[
				{ id: "a", observedAt: LAST_MONTH },
				{
					id: "off",
					enabled: false,
					backend: "sandbox",
					sandboxAllowance: create(SandboxAllowanceSchema),
					observedAt: LAST_MONTH,
				},
			],
			{ usageObservedAt: LAST_MONTH },
		);
		expect(await measured(account, { a: 7, off: 30 })).toMatchObject({
			spentMicros: 37,
			usageObservedAt: COVERED,
		});
	});

	it("does not charge last month's figure to an account dated this month", async () => {
		const account = configured(
			[{ id: "a", spentMicros: 80, observedAt: LAST_MONTH }, { id: "b" }],
			{ spentMicros: 0, usageObservedAt: THIS_MONTH },
		);
		expect(
			await measured(account, { a: 80, b: 5 }, { a: LAST_MONTH }),
		).toMatchObject({ spentMicros: 5, usageObservedAt: THIS_MONTH });
	});

	it("leaves an account dated after the readings alone", async () => {
		const account = configured([{ id: "a", observedAt: LAST_MONTH }], {
			spentMicros: 3,
			usageObservedAt: THIS_MONTH,
		});
		expect(
			await measured(account, { a: 80 }, { a: "2026-10-30T07:00:00.000Z" }),
		).toMatchObject({ spentMicros: 3, usageObservedAt: THIS_MONTH });
	});

	it("dates the account by its least covered reading", async () => {
		const older = "2026-11-16T08:00:00.000Z";
		const account = configured([{ id: "a" }, { id: "b" }]);
		expect(await measured(account, { a: 1, b: 2 }, { b: older })).toMatchObject(
			{ spentMicros: 3, usageObservedAt: older },
		);
	});

	it("keeps an offer's watermark while it dates an allowance or an expired price", async () => {
		const account = configured([
			{
				id: "sandbox",
				backend: "sandbox",
				sandboxAllowance: create(SandboxAllowanceSchema),
			},
			{ id: "minutes", freeMinutes: 100 },
			{ id: "expired", validUntil: "2026-11-10T00:00:00Z" },
		]);
		expect(
			(await measured(account, { sandbox: 3, minutes: 4, expired: 5 })).offers,
		).toMatchObject([
			{ spentMicros: 3, observedAt: THIS_MONTH },
			{ spentMicros: 4, observedAt: THIS_MONTH, freeMinutes: 100 },
			{ spentMicros: 5, observedAt: THIS_MONTH },
		]);
	});

	it("takes only a higher figure from a reading older than the configured one", async () => {
		const newer = "2026-11-18T00:00:00Z";
		const account = configured([
			{ id: "a", spentMicros: 5, observedAt: newer },
			{ id: "b", spentMicros: 50, observedAt: newer },
		]);
		expect((await measured(account, { a: 9, b: 9 })).offers).toMatchObject([
			{ spentMicros: 9, observedAt: newer },
			{ spentMicros: 50, observedAt: newer },
		]);
	});
});
