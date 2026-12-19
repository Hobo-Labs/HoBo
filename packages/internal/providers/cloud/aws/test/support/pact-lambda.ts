import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { HttpTransport } from "@hobo/core";
import { parsePactDocument } from "@hobo/testing-contract-harness";
import {
	type PactLifecycle,
	type PactWorld,
	pactBackedTransport,
} from "@hobo/testing-core";
import { afterEach, expect } from "vitest";

const PACT_PATH = fileURLToPath(
	new URL(
		"../../contracts/provider-aws-lambda-hosting.pact.json",
		import.meta.url,
	),
);
export const LAMBDA_HOSTING_PACT = parsePactDocument(
	JSON.parse(readFileSync(PACT_PATH, "utf8")),
	PACT_PATH,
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

export function steady(answers: Readonly<Record<string, string>>) {
	return lifecycle("steady", { steady: answers });
}

export function trackLambdaWorlds(): (scenario: PactLifecycle) => PactWorld {
	const worlds: PactWorld[] = [];
	afterEach(() => {
		for (const finished of worlds.splice(0)) {
			expect(finished.countUnmatched()).toBe(0);
			expect(finished.fidelityViolations()).toEqual([]);
		}
	});
	return (scenario) => {
		const world = pactBackedTransport(LAMBDA_HOSTING_PACT, {
			lifecycle: scenario,
		});
		worlds.push(world);
		return world;
	};
}

export function phased(
	phases: readonly PactWorld[],
	advanceOn: { readonly method: string; readonly path: string },
): HttpTransport {
	let current = 0;
	return async (request) => {
		const serving = phases[current];
		if (serving === undefined) throw new Error("every phase has been served");
		const answer = await serving.transport(request);
		if (
			request.method === advanceOn.method &&
			new URL(request.url).pathname === advanceOn.path &&
			answer.status < 300
		) {
			current += 1;
		}
		return answer;
	};
}
