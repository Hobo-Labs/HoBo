import { afterEach, describe, expect, it } from "vitest";
import {
	DepotUsageReader,
	NamespaceUsageReader,
	PROVIDER_USAGE_TIMEOUT_MS,
	type ProviderUsageReader,
	WarpbuildUsageReader,
} from "../src/provider-usage/index.js";
import { requestLine } from "../test/support/pact-world.js";
import {
	loadUsagePact,
	USAGE_PACT_ORIGINS,
	type UsagePactProvider,
	type UsagePactWorlds,
	usagePactWorlds,
} from "../test/support/provider-usage-pact.js";

const NOW = Date.UTC(2026, 10, 17, 12);
const WINDOW = { startMs: Date.UTC(2026, 10, 1), endMs: NOW };

const opened: UsagePactWorlds[] = [];

afterEach(() => {
	for (const { worlds } of opened.splice(0))
		for (const world of worlds.values()) {
			expect(world.countUnmatched()).toBe(0);
			expect(world.fidelityViolations()).toEqual([]);
		}
});

function reader(
	provider: UsagePactProvider,
	fetchImpl: typeof fetch,
): ProviderUsageReader {
	const http = { fetch: fetchImpl, timeoutMs: PROVIDER_USAGE_TIMEOUT_MS };
	if (provider === "depot")
		return new DepotUsageReader({
			...http,
			baseUrl: USAGE_PACT_ORIGINS.depot,
		});
	if (provider === "namespace")
		return new NamespaceUsageReader({
			...http,
			originOf: (region) =>
				USAGE_PACT_ORIGINS.namespace.replace("us.", `${region}.`),
		});
	return new WarpbuildUsageReader({
		...http,
		baseUrl: USAGE_PACT_ORIGINS.warpbuild,
	});
}

const CASES: ReadonlyArray<
	Readonly<{
		provider: UsagePactProvider;
		region: string | undefined;
		reads: ReadonlyArray<readonly [token: string, usd: number | undefined]>;
	}>
> = [
	{
		provider: "depot",
		region: undefined,
		reads: [
			["depot-usage-token", 123.45],
			["depot-revoked-token", undefined],
			["depot-idle-token", 0],
			["depot-internal-token", undefined],
		],
	},
	{
		provider: "namespace",
		region: "us",
		reads: [
			["namespace-usage-token", 60],
			["namespace-revoked-token", undefined],
		],
	},
	{
		provider: "warpbuild",
		region: undefined,
		reads: [
			["warpbuild-usage-token", 42.5],
			["warpbuild-revoked-token", undefined],
		],
	},
];

describe.each(CASES)("the $provider usage pact", (entry) => {
	it("is read through every declared interaction", async () => {
		const pact = loadUsagePact(entry.provider);
		expect(pact.interactions).toHaveLength(entry.reads.length);
		const pacts = usagePactWorlds([entry.provider]);
		opened.push(pacts);
		const usage = reader(entry.provider, pacts.fetch);

		for (const [token, usd] of entry.reads) {
			const spent = await usage.spentUsd({
				window: WINDOW,
				token,
				region: entry.region,
			});
			if (usd === undefined) expect(spent).toBeUndefined();
			else expect(spent).toBeCloseTo(usd, 6);
		}

		const calls = pacts.worlds.get(entry.provider)?.calls ?? [];
		expect(calls.map(requestLine)).toEqual(
			pact.interactions.map((interaction) => requestLine(interaction.request)),
		);
		expect(calls.map((call) => call.headers?.authorization)).toEqual(
			pact.interactions.map(
				(interaction) => interaction.request.headers?.authorization,
			),
		);
	});

	it("names only read procedures", () => {
		for (const interaction of loadUsagePact(entry.provider).interactions)
			expect(interaction.request.path).toMatch(
				/\/(?:GetGithubActionsUsageProjection|GetUsage|reports\/billing\/ci)(?:\?|$)/u,
			);
	});
});

it("reports a usage read the pacts do not record", async () => {
	const pacts = usagePactWorlds(["depot"]);
	await reader("depot", pacts.fetch).spentUsd({
		window: WINDOW,
		token: "depot-unrecorded-token",
		region: undefined,
	});
	expect(
		pacts.worlds
			.get("depot")
			?.fidelityViolations()
			.map((violation) => violation.kind),
	).toEqual(["header-mismatch"]);
});
