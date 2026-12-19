import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { generateAgent37TestApiKey } from "@hobo/runners-agent37/fake";
import { parsePactDocument } from "@hobo/testing-contract-harness";
import { type PactWorld, pactBackedTransport } from "@hobo/testing-core";
import { afterEach, expect } from "vitest";

export const AGENT37_PACT_API_KEY = generateAgent37TestApiKey();
export const AGENT37_PACT_REVOKED_API_KEY = generateAgent37TestApiKey();
export const AGENT37_PACT_INSTANCE_ID = "pa37fixt01";
export const AGENT37_PACT_WEBHOOK_ID = "k3fixt0001";

const AGENT37_PACT_PATH = fileURLToPath(
	new URL(
		"../../contracts/pacts/agent37_sandbox_api.pact.json",
		import.meta.url,
	),
);

export const AGENT37_SANDBOX_API_PACT = parsePactDocument(
	JSON.parse(
		readFileSync(AGENT37_PACT_PATH, "utf8")
			.replaceAll("<revoked-runtime-api-key>", AGENT37_PACT_REVOKED_API_KEY)
			.replaceAll("<runtime-api-key>", AGENT37_PACT_API_KEY),
	),
	AGENT37_PACT_PATH,
);

export function trackAgent37PactWorlds(): () => PactWorld {
	const worlds: PactWorld[] = [];
	afterEach(() => {
		for (const finished of worlds.splice(0)) {
			expect(finished.countUnmatched()).toBe(0);
			expect(finished.fidelityViolations()).toEqual([]);
		}
	});
	return () => {
		const world = pactBackedTransport(AGENT37_SANDBOX_API_PACT);
		worlds.push(world);
		return world;
	};
}

export function replaceFirstAnswers(
	world: PactWorld,
	faults: readonly (() => Response)[],
): typeof fetch {
	let calls = 0;
	return async (input, init) => {
		const recorded = await world.fetchImpl(input, init);
		const fault = faults[calls];
		calls += 1;
		return fault === undefined ? recorded : fault();
	};
}
