import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pact } from "@pact-foundation/pact";
import { expect, it } from "vitest";
import {
	PROVIDER_USAGE_TIMEOUT_MS,
	VERCEL_USAGE_PATH,
	type VercelSandboxUsage,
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

const earlier = {
	...usage,
	ChargePeriodStart: "2026-10-20T07:00:00.000Z",
	ChargePeriodEnd: "2026-10-21T07:00:00.000Z",
	EffectiveCost: 99,
};

const other = {
	...usage,
	ChargePeriodStart: "2026-11-04T08:00:00.000Z",
	ChargePeriodEnd: "2026-11-05T08:00:00.000Z",
	EffectiveCost: "1.2e-7",
	ServiceName: "Edge Requests",
	x_ServiceCategory: "Vercel Delivery Network",
};

const charges = [
	earlier,
	{
		...usage,
		ChargePeriodStart: "2026-10-31T07:00:00.000Z",
		ChargePeriodEnd: "2026-11-01T07:00:00.000Z",
		EffectiveCost: 1,
	},
	usage,
	{ ...usage, EffectiveCost: "2.25", ServiceName: "Provisioned Memory" },
	other,
	{
		...usage,
		ChargeCategory: "Credit",
		EffectiveCost: -5,
		x_ServiceCategory: null,
	},
];

type Reply = Readonly<{ status: number; type: string; body: string }>;

const listed = (rows: readonly object[]): Reply => ({
	status: 200,
	type: JSON_LINES,
	body: rows.map((row) => `${JSON.stringify(row)}\n`).join(""),
});

const refusal = (status: number, code: string, message: string): Reply => ({
	status,
	type: "application/json",
	body: JSON.stringify({ error: { code, message } }),
});

const CASES: ReadonlyArray<
	Readonly<{
		state: string;
		reply: Reply;
		usage: VercelSandboxUsage | undefined;
	}>
> = [
	{
		state: "the team's Sandboxes cost $8.50 since the month's first day",
		reply: listed(charges),
		usage: {
			spentUsd: 8.5,
			coveredThroughMs: Date.parse(usage.ChargePeriodStart),
		},
	},
	{
		state: "the team ran Sandboxes last month and only other services since",
		reply: listed([earlier, other]),
		usage: { spentUsd: 0, coveredThroughMs: window.startMs },
	},
	{
		state: "no charge names Sandbox",
		reply: listed([other]),
		usage: undefined,
	},
	{
		state: "the team has no charges",
		reply: listed([]),
		usage: undefined,
	},
	{
		state: "the token's role cannot read billing",
		reply: refusal(403, "forbidden", "Not authorized"),
		usage: undefined,
	},
	{
		state: "billing data is unavailable",
		reply: refusal(
			503,
			"billing_data_unavailable",
			"Billing data is temporarily unavailable",
		),
		usage: undefined,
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
					from: "2026-10-01T00:00:00.000Z",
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
					await reader.usage({
						window,
						token: "vercel-usage-token",
						teamId: "team_test",
					}),
				).toEqual(entry.usage);
			});
		expect(await readdir(dir)).toHaveLength(1);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
