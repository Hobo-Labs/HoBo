import type { PactDocument } from "@hobo/testing-contract-harness";
import {
	type PactLifecycle,
	type PactWorld,
	pactBackedTransport,
} from "@hobo/testing-core";
import { expect } from "vitest";

export {
	loadPackagePact,
	requestLine,
} from "../../src/testing/package-pact.js";

export function pactScenario(
	pact: PactDocument,
	...prefixes: readonly string[]
): PactDocument {
	return {
		...pact,
		interactions: pact.interactions.filter((interaction) =>
			prefixes.some((prefix) =>
				interaction.description.startsWith(`${prefix}: `),
			),
		),
	};
}

export type ReplayedCall = Readonly<{
	method: string;
	url: URL;
	body: string;
}>;

export function replayingFetch(world: () => PactWorld) {
	const calls: ReplayedCall[] = [];
	const replay: typeof globalThis.fetch = async (input, init) => {
		const request = new Request(input, init);
		const body = await request.text();
		calls.push({ method: request.method, url: new URL(request.url), body });
		return world().fetchImpl(request.url, {
			method: request.method,
			headers: request.headers,
			body: body === "" ? null : body,
		});
	};
	return { fetch: replay, calls };
}

export type PactWorlds = Readonly<{
	open(pact: PactDocument, lifecycle?: PactLifecycle): PactWorld;
	assertHonoured(): void;
}>;

export function pactWorlds(): PactWorlds {
	const opened: PactWorld[] = [];
	return {
		open(pact, lifecycle) {
			const world = pactBackedTransport(
				pact,
				lifecycle === undefined ? {} : { lifecycle },
			);
			opened.push(world);
			return world;
		},
		assertHonoured() {
			for (const world of opened.splice(0)) {
				expect(world.countUnmatched()).toBe(0);
				expect(world.fidelityViolations()).toEqual([]);
			}
		},
	};
}
