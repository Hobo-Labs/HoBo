import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parsePactDocument } from "@hobo/testing-contract-harness";
import {
	type PactLifecycle,
	type PactWorld,
	pactBackedTransport,
} from "@hobo/testing-core";
import { afterEach, expect } from "vitest";

const PACT_PATH = fileURLToPath(
	new URL("../../contracts/provider-gcp-resolvers.pact.json", import.meta.url),
);
export const GCP_RESOLVERS_PACT = parsePactDocument(
	JSON.parse(readFileSync(PACT_PATH, "utf8")),
	PACT_PATH,
);

export const GCP_PACT_OWNER = `sha256:${"a1".repeat(32)}`;

export type Answers = Readonly<
	Record<string, Readonly<Record<string, string>>>
>;

export function lifecycle(
	initial: string,
	answers: Answers,
	transitions: Readonly<Record<string, string>> = {},
): PactLifecycle {
	return { initial, created: initial, creates: [], answers, transitions };
}

export function trackGcpWorlds(): (scenario: PactLifecycle) => PactWorld {
	const worlds: PactWorld[] = [];
	afterEach(() => {
		for (const finished of worlds.splice(0)) {
			expect(finished.countUnmatched()).toBe(0);
			expect(finished.fidelityViolations()).toEqual([]);
		}
	});
	return (scenario) => {
		const world = pactBackedTransport(GCP_RESOLVERS_PACT, {
			lifecycle: scenario,
		});
		worlds.push(world);
		return world;
	};
}
