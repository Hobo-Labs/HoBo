import { create } from "@bufbuild/protobuf";
import {
	AccountSchema,
	ConfigurationSchema,
	ConfigurationStateSchema,
	OfferSchema,
	SandboxAllowanceSchema,
} from "@hobo/ci-core";
import { describe, expect, it } from "vitest";
import {
	type ProviderOfferSpend,
	withProviderUsage,
} from "../src/relay-cache/provider-usage.js";

const READ_AT = "2026-11-17T12:00:00.000Z";
const THIS_MONTH = "2026-11-02T00:00:00Z";
const LAST_MONTH = "2026-10-20T00:00:00Z";

function configured(
	offers: Parameters<typeof create<typeof OfferSchema>>[1][],
	account: Parameters<typeof create<typeof AccountSchema>>[1] = {},
) {
	return create(ConfigurationStateSchema, {
		revision: 7,
		configuration: create(ConfigurationSchema, {
			accounts: [
				create(AccountSchema, {
					id: "acct",
					...account,
					offers: offers.map((offer) =>
						create(OfferSchema, {
							observedAt: THIS_MONTH,
							validUntil: "2026-12-31T00:00:00Z",
							priceMicrosPerMinute: 1000,
							...offer,
						}),
					),
				}),
			],
		}),
	});
}

async function measured(
	state: ReturnType<typeof configured>,
	spend: Readonly<Record<string, Partial<ProviderOfferSpend>>>,
) {
	const result = await withProviderUsage(state, {
		observed: async () =>
			new Map(
				Object.entries(spend).map(([id, entry]) => [
					id,
					{ observedAt: READ_AT, spentMicros: 0, ...entry },
				]),
			),
	});
	const account = result.configuration?.accounts[0];
	if (!account) throw new Error("account");
	return account;
}

describe("measured provider spend in the relay's configuration", () => {
	it("returns the configured state itself when nothing is measured", async () => {
		const state = configured([{ id: "a", spentMicros: 5 }]);
		expect(
			await withProviderUsage(state, { observed: async () => undefined }),
		).toBe(state);
		expect(
			await withProviderUsage(state, { observed: async () => new Map() }),
		).toBe(state);
	});

	it("moves every fully measured watermark with its spend and leaves the source untouched", async () => {
		const state = configured([{ id: "a", spentMicros: 5 }]);
		expect(await measured(state, { a: { spentMicros: 70 } })).toMatchObject({
			spentMicros: 70,
			usageObservedAt: READ_AT,
			offers: [{ spentMicros: 70, observedAt: READ_AT }],
		});
		expect(state.configuration?.accounts[0]?.offers[0]?.spentMicros).toBe(5);
	});

	it("never lowers a figure the owner recorded this month", async () => {
		const state = configured([{ id: "a", spentMicros: 90 }], {
			spentMicros: 120,
			usageObservedAt: THIS_MONTH,
		});
		expect(await measured(state, { a: { spentMicros: 70 } })).toMatchObject({
			spentMicros: 120,
			usageObservedAt: THIS_MONTH,
			offers: [{ spentMicros: 90, observedAt: THIS_MONTH }],
		});
	});

	it("replaces last month's figures with this month's", async () => {
		const state = configured(
			[{ id: "a", spentMicros: 90, observedAt: LAST_MONTH }],
			{ spentMicros: 120, usageObservedAt: LAST_MONTH },
		);
		expect(await measured(state, { a: { spentMicros: 7 } })).toMatchObject({
			spentMicros: 7,
			usageObservedAt: READ_AT,
			offers: [{ spentMicros: 7, observedAt: READ_AT }],
		});
	});

	it("keeps configured spend for an unmeasured priced offer and the account's old watermark", async () => {
		const state = configured(
			[
				{ id: "a", spentMicros: 5 },
				{ id: "b", spentMicros: 40 },
				{ id: "free", priceMicrosPerMinute: 0 },
			],
			{ usageObservedAt: THIS_MONTH },
		);
		expect(await measured(state, { a: { spentMicros: 70 } })).toMatchObject({
			spentMicros: 110,
			usageObservedAt: THIS_MONTH,
			offers: [
				{ spentMicros: 70 },
				{ spentMicros: 40, observedAt: THIS_MONTH },
				{ spentMicros: 0 },
			],
		});
	});

	it("dates the account by its oldest reading", async () => {
		const older = "2026-11-17T11:00:00.000Z";
		const state = configured([{ id: "a" }, { id: "b" }]);
		expect(
			await measured(state, {
				a: { spentMicros: 1 },
				b: { spentMicros: 2, observedAt: older },
			}),
		).toMatchObject({ spentMicros: 3, usageObservedAt: older });
	});

	it("lowers free minutes to what the provider has left and never raises them", async () => {
		const state = configured([
			{ id: "a", freeMinutes: 500 },
			{ id: "b", freeMinutes: 100 },
			{ id: "c", freeMinutes: 100 },
		]);
		const account = await measured(state, {
			a: { freeMinutesLeft: 20 },
			b: { freeMinutesLeft: 2000 },
			c: {},
		});
		expect(account.offers).toMatchObject([
			{ freeMinutes: 20, observedAt: READ_AT },
			{ freeMinutes: 100, observedAt: READ_AT },
			{ freeMinutes: 100, observedAt: THIS_MONTH },
		]);
	});

	it("keeps the watermark of an offer whose allowance is not measured or whose price has expired", async () => {
		const state = configured([
			{
				id: "a",
				backend: "sandbox",
				sandboxAllowance: create(SandboxAllowanceSchema),
			},
			{ id: "b", validUntil: "2026-11-10T00:00:00Z" },
		]);
		const account = await measured(state, {
			a: { spentMicros: 3 },
			b: { spentMicros: 4 },
		});
		expect(account.offers).toMatchObject([
			{ spentMicros: 3, observedAt: THIS_MONTH },
			{ spentMicros: 4, observedAt: THIS_MONTH },
		]);
	});

	it("takes only a higher figure from a reading older than the configured one", async () => {
		const newer = "2026-11-18T00:00:00Z";
		const state = configured([
			{ id: "a", spentMicros: 5, observedAt: newer },
			{ id: "b", spentMicros: 50, observedAt: newer },
		]);
		const account = await measured(state, {
			a: { spentMicros: 9 },
			b: { spentMicros: 9 },
		});
		expect(account.offers).toMatchObject([
			{ spentMicros: 9, observedAt: newer },
			{ spentMicros: 50, observedAt: newer },
		]);
	});
});
