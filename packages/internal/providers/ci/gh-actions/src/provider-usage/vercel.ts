import { z } from "zod";
import {
	readJsonLines,
	type UsageHttpDeps,
	type UsageWindow,
	usableUsd,
} from "./reader.js";

export const VERCEL_USAGE_SOURCE =
	"https://vercel.com/docs/rest-api/billing/list-focus-billing-charges";
export const VERCEL_USAGE_OBSERVED_AT = "2026-12-23";
export const VERCEL_API_ORIGIN = "https://api.vercel.com";
export const VERCEL_USAGE_PATH = "/v1/billing/charges";

const amount = z.union([
	z.number(),
	z
		.string()
		.regex(/^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/iu)
		.transform(Number),
]);

const charge = z.object({
	BillingCurrency: z.literal("USD"),
	ChargeCategory: z.string(),
	ChargePeriodStart: z.iso.datetime().transform(Date.parse),
	ChargePeriodEnd: z.iso.datetime().transform(Date.parse),
	EffectiveCost: amount,
	ServiceName: z.string(),
	x_ServiceCategory: z.string().nullish(),
});

const EARLIER_CHARGES_MS = 31 * 24 * 60 * 60_000;

const SANDBOX = /\bsandbox\b/iu;

function isSandboxUsage(row: z.infer<typeof charge>): boolean {
	return (
		row.ChargeCategory === "Usage" &&
		(SANDBOX.test(row.ServiceName) || SANDBOX.test(row.x_ServiceCategory ?? ""))
	);
}

export type VercelSandboxUsageRequest = Readonly<{
	window: UsageWindow;
	token: string;
	teamId: string;
}>;

export type VercelSandboxUsage = Readonly<{
	spentUsd: number;
	coveredThroughMs: number;
}>;

export type VercelSandboxUsageReaderDeps = UsageHttpDeps &
	Readonly<{
		baseUrl: string;
	}>;

export class VercelSandboxUsageReader {
	readonly source = VERCEL_USAGE_SOURCE;

	constructor(private readonly deps: VercelSandboxUsageReaderDeps) {}

	async usage(
		request: VercelSandboxUsageRequest,
	): Promise<VercelSandboxUsage | undefined> {
		const { startMs, endMs } = request.window;
		const query = new URLSearchParams([
			["teamId", request.teamId],
			["from", new Date(startMs - EARLIER_CHARGES_MS).toISOString()],
			["to", new Date(endMs).toISOString()],
		]);
		const charges = await readJsonLines(
			this.deps,
			`${this.deps.baseUrl.replace(/\/+$/u, "")}${VERCEL_USAGE_PATH}?${query}`,
			{
				method: "GET",
				headers: new Map([
					["accept", "application/jsonl"],
					["authorization", `Bearer ${request.token}`],
				]),
				body: undefined,
			},
			charge,
		);
		const sandbox = charges?.filter(
			(row) => isSandboxUsage(row) && row.ChargePeriodStart < endMs,
		);
		if (sandbox === undefined || sandbox.length === 0) return undefined;
		const spentUsd = usableUsd(
			sandbox
				.filter((row) => row.ChargePeriodEnd > startMs)
				.reduce((sum, row) => sum + row.EffectiveCost, 0),
		);
		const coveredThroughMs = sandbox.reduce(
			(latest, row) => Math.max(latest, row.ChargePeriodStart),
			startMs,
		);
		return spentUsd === undefined ? undefined : { spentUsd, coveredThroughMs };
	}
}
