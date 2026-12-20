import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
	type PactDocument,
	parsePactDocument,
} from "@hobo/testing-contract-harness";
import {
	type PactLifecycle,
	type PactWorld,
	pactBackedTransport,
} from "@hobo/testing-core";
import { afterEach, expect } from "vitest";

function loadPact(name: string): PactDocument {
	const path = fileURLToPath(
		new URL(`../../contracts/${name}`, import.meta.url),
	);
	return parsePactDocument(JSON.parse(readFileSync(path, "utf8")), path);
}

export const HETZNER_API_PACT = loadPact(
	"provider-hetzner-api-resolvers.pact.json",
);
export const OBJECT_STORAGE_PACT = loadPact(
	"provider-hetzner-object-storage.pact.json",
);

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

export function startingAt(
	scenario: PactLifecycle,
	initial: string,
): PactLifecycle {
	return { ...scenario, initial, created: initial };
}

export function steady(answers: Readonly<Record<string, string>>) {
	return lifecycle("steady", { steady: answers });
}

export function trackHetznerWorlds(): (
	pact: PactDocument,
	scenario: PactLifecycle,
) => PactWorld {
	const worlds: PactWorld[] = [];
	afterEach(() => {
		for (const finished of worlds.splice(0)) {
			expect(finished.countUnmatched()).toBe(0);
			expect(finished.fidelityViolations()).toEqual([]);
		}
	});
	return (pact, scenario) => {
		const world = pactBackedTransport(pact, { lifecycle: scenario });
		worlds.push(world);
		return world;
	};
}
