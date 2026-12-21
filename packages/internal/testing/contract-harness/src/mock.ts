import { firstHeaderMismatch } from "./headers.js";
import type { PactDocument, PactRequest, PactResponse } from "./pact.js";
import { matchesPactBody } from "./subset.js";
import type { ProviderStub } from "./verify.js";

export function createMockProviderFromPact(pact: PactDocument): ProviderStub {
	return {
		name: pact.provider.name,
		handle(request: PactRequest): PactResponse {
			const interaction = findMatchingInteraction(pact, request);
			if (!interaction) {
				return {
					status: 404,
					body: { error: { code: "PACT_NO_INTERACTION" } },
				};
			}
			return interaction.response;
		},
	};
}

function findMatchingInteraction(
	pact: PactDocument,
	request: PactRequest,
): PactDocument["interactions"][number] | undefined {
	let fallback: PactDocument["interactions"][number] | undefined;
	for (const interaction of pact.interactions) {
		if (fallback && interaction.request.body === undefined) continue;
		if (!requestMatchesInteraction(request, interaction.request)) continue;
		if (request.body === undefined || interaction.request.body !== undefined)
			return interaction;
		fallback = interaction;
	}
	return fallback;
}

function requestMatchesInteraction(
	actual: PactRequest,
	expected: PactRequest,
): boolean {
	if (actual.method !== expected.method || actual.path !== expected.path) {
		return false;
	}

	if (firstHeaderMismatch(expected.headers, actual.headers)) {
		return false;
	}

	if (expected.body !== undefined) {
		return matchesPactBody(expected.body, actual.body);
	}

	return true;
}
