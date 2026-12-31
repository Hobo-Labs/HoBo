import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { externalProviderSpend } from "../ci/route-runner.mts";

const committed = JSON.parse(
	readFileSync(new URL("../../.hobo/ci.json", import.meta.url), "utf8"),
);
const integrations: readonly {
	id: string;
	provider: string;
	enabled?: unknown;
}[] = committed.integrations;
const runnerProviders = ["blacksmith", "depot", "jog", "boat"];
const policyProviders = Object.entries(
	committed.environments as Record<
		string,
		{ policy: { providers: { id: string; enabled?: unknown }[] } }
	>,
).flatMap(([environment, { policy }]) =>
	policy.providers.map((provider) => ({ environment, provider })),
);

describe("committed runner provider integrations", () => {
	it("declares every runner provider the router can spend on", () => {
		assert.deepEqual(
			[...new Set(integrations.map((entry) => entry.provider))].sort(),
			[...runnerProviders].sort(),
		);
		for (const provider of runnerProviders)
			assert.ok(externalProviderSpend(provider), provider);
	});

	it("keeps every runner provider integration enabled", () => {
		assert.deepEqual(
			integrations
				.filter((entry) => entry.enabled !== true)
				.map((entry) => entry.id),
			[],
		);
	});

	it("keeps every policy provider in every environment enabled", () => {
		assert.ok(policyProviders.length > 0);
		assert.deepEqual(
			policyProviders
				.filter(({ provider }) => provider.enabled !== true)
				.map(({ environment, provider }) => `${environment}:${provider.id}`),
			[],
		);
	});

	it("keeps every external pool able to take work", () => {
		const pools: readonly { maxRunners: number; enabled?: boolean }[] =
			committed.runnerRouting.externalPools;
		assert.ok(pools.length > 0);
		for (const pool of pools) {
			assert.ok(pool.maxRunners >= 1, JSON.stringify(pool));
			if ("enabled" in pool) assert.equal(pool.enabled, true);
		}
	});
});
