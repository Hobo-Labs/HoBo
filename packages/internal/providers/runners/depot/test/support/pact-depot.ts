import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parsePactDocument } from "@hobo/testing-contract-harness";
import { type PactWorld, pactBackedTransport } from "@hobo/testing-core";
import { afterEach, expect } from "vitest";

export const DEPOT_PACT_PROJECT_ID = "proj-1";
export const DEPOT_PACT_TOKEN = "depot-pact-project-token";
export const DEPOT_PACT_REVOKED_TOKEN = "depot-pact-revoked-token";
export const DEPOT_PACT_RUNNING_BUILD_ID = "bld-pact-01";
export const DEPOT_PACT_UNSPECIFIED_BUILD_ID = "bld-pact-02";

const DEPOT_PACT_PATH = fileURLToPath(
	new URL("../../contracts/depot-build-api.pact.json", import.meta.url),
);

export const DEPOT_BUILD_API_PACT = parsePactDocument(
	JSON.parse(readFileSync(DEPOT_PACT_PATH, "utf8")),
	DEPOT_PACT_PATH,
);

export function trackDepotPactWorlds(): () => PactWorld {
	const worlds: PactWorld[] = [];
	afterEach(() => {
		for (const finished of worlds.splice(0)) {
			expect(finished.countUnmatched()).toBe(0);
			expect(finished.fidelityViolations()).toEqual([]);
		}
	});
	return () => {
		const world = pactBackedTransport(DEPOT_BUILD_API_PACT);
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
