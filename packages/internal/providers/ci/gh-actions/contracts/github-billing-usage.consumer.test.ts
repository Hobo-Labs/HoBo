import { expect, it } from "vitest";
import {
	GithubMinutesReader,
	includedMinutesOfPlan,
} from "../src/billing-usage.js";
import {
	loadPackagePact,
	pactWorlds,
	requestLine,
} from "../test/support/pact-world.js";

const pact = loadPackagePact("github-billing-usage.pact.json");

const NOW = Date.UTC(2026, 10, 17, 12);

function reader(fetchImpl: typeof fetch, token = "test-token") {
	return new GithubMinutesReader({
		baseUrl: "https://api.github.test",
		token: async () => token,
		plan: undefined,
		recentMinutes: undefined,
		now: () => NOW,
		cacheMs: 0,
		fetch: fetchImpl,
	});
}

it("reads Actions minutes through every declared GitHub billing interaction", async () => {
	expect(pact.interactions).toHaveLength(15);
	const worlds = pactWorlds();
	const world = worlds.open(pact);
	const minutes = reader(world.fetchImpl);

	expect(await minutes.usage("test-org")).toEqual({
		usedMinutes: 1000,
		includedMinutes: includedMinutesOfPlan("team"),
	});
	expect(await minutes.usage("test-user")).toEqual({
		usedMinutes: 200,
		includedMinutes: includedMinutesOfPlan("pro"),
	});
	expect(await minutes.usage("locked-org")).toBeUndefined();
	expect(await minutes.usage("octo")).toEqual({
		usedMinutes: 1800,
		includedMinutes: includedMinutesOfPlan("team"),
	});
	expect(await minutes.usage("over-org")).toEqual({
		usedMinutes: 2500,
		includedMinutes: includedMinutesOfPlan("team"),
	});
	expect(await minutes.usage("legacy-org")).toBeUndefined();
	expect(await minutes.usage("never-seen-owner")).toBeUndefined();

	expect(world.calls.map(requestLine)).toEqual(
		pact.interactions.map((interaction) => requestLine(interaction.request)),
	);
	expect(world.calls.map((call) => call.headers?.authorization ?? "")).toEqual(
		pact.interactions.map(() => "Bearer test-token"),
	);
	worlds.assertHonoured();
});

it("reports a billing read the pact does not record", async () => {
	const world = pactWorlds().open(pact);
	await reader(world.fetchImpl).usage("unrecorded-org");
	expect(world.fidelityViolations().map((violation) => violation.kind)).toEqual(
		["unmatched-path", "unmatched-path"],
	);
	expect(world.countUnmatched()).toBe(2);
});
