import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pact } from "@pact-foundation/pact";
import { expect, it } from "vitest";
import {
	PROVIDER_USAGE_TIMEOUT_MS,
	VERCEL_USAGE_PATH,
	VercelSandboxUsageReader,
} from "../src/provider-usage/index.js";

const JSON_LINES = "application/jsonl";
const window = {
	startMs: Date.parse("2026-11-01T00:00:00.000Z"),
	endMs: Date.parse("2026-11-17T12:00:00.000Z"),
};

const usage = {
	BilledCost: 0,
	BillingCurrency: "USD",
	ChargeCategory: "Usage",
	ChargePeriodStart: "2026-11-02T08:00:00.000Z",
	ChargePeriodEnd: "2026-11-03T08:00:00.000Z",
	EffectiveCost: 5.25,
	ServiceName: "Sandbox Active CPU",
	x_ServiceCategory: "Vercel Sandbox",
};

const charges = [
	{
		...usage,
		ChargePeriodStart: "2026-10-31T07:00:00.000Z",
		ChargePeriodEnd: "2026-11-01T07:00:00.000Z",
		EffectiveCost: 99,
	},
	usage,
	{ ...usage, EffectiveCost: "2.25", ServiceName: "Provisioned Memory" },
	{
		...usage,
		EffectiveCost: 12.5,
		ServiceName: "Edge Requests",
		x_ServiceCategory: "Vercel Delivery Network",
	},
	{
		...usage,
		ChargeCategory: "Credit",
		EffectiveCost: -5,
		x_ServiceCategory: null,
	},
];

type Reply = Readonly<{ status: number; type: string; body: string }>;

const refusal = (status: number, code: string, message: string): Reply => ({
	status,
	type: "application/json",
	body: JSON.stringify({ error: { code, message } }),
});

const CASES: ReadonlyArray<
	Readonly<{ state: string; reply: Reply; usd: number | undefined }>
> = [
	{
		state: "the team's Sandboxes cost $7.50 this month, beside other charges",
		reply: {
			status: 200,
			type: JSON_LINES,
			body: charges.map((row) => `${JSON.stringify(row)}\n`).join(""),
		},
		usd: 7.5,
	},
	{
		state: "the team has no charges this month",
		reply: { status: 200, type: JSON_LINES, body: "" },
		usd: undefined,
	},
	{
		state: "the token's role cannot read billing",
		reply: refusal(403, "forbidden", "Not authorized"),
		usd: undefined,
	},
	{
		state: "billing data is unavailable",
		reply: refusal(
			503,
			"billing_data_unavailable",
			"Billing data is temporarily unavailable",
		),
		usd: undefined,
	},
];

it.each(CASES)("reads Sandbox spend when $state", async (entry) => {
	const dir = await mkdtemp(join(tmpdir(), "vercel-usage-pact-"));
	try {
		await new Pact({
			consumer: "HoboCiProviderUsage",
			provider: "VercelBillingApi",
			dir,
			logLevel: "error",
		})
			.addInteraction()
			.given(entry.state)
			.uponReceiving("a read of the month's team charges")
			.withRequest("GET", VERCEL_USAGE_PATH, (request) => {
				request.query({
					teamId: "team_test",
					from: "2026-11-01T00:00:00.000Z",
					to: "2026-11-17T12:00:00.000Z",
				});
				request.headers({
					Accept: JSON_LINES,
					Authorization: "Bearer vercel-usage-token",
				});
			})
			.willRespondWith(entry.reply.status, (response) => {
				response.body(entry.reply.type, Buffer.from(entry.reply.body));
			})
			.executeTest(async (mock) => {
				const reader = new VercelSandboxUsageReader({
					fetch,
					timeoutMs: PROVIDER_USAGE_TIMEOUT_MS,
					baseUrl: mock.url,
				});
				expect(
					await reader.spentUsd({
						window,
						token: "vercel-usage-token",
						teamId: "team_test",
					}),
				).toBe(entry.usd);
			});
		expect(await readdir(dir)).toHaveLength(1);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
