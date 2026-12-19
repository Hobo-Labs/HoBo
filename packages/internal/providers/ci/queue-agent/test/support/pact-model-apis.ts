import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
	type PactDocument,
	parsePactDocument,
} from "@hobo/testing-contract-harness";
import { type PactWorld, pactBackedTransport } from "@hobo/testing-core";
import { afterEach, expect } from "vitest";

export const ANTHROPIC_PACT_API_KEY = "anthropic-pact-test-key";

function loadPact(fileName: string): PactDocument {
	const path = fileURLToPath(
		new URL(`../../contracts/${fileName}`, import.meta.url),
	);
	return parsePactDocument(JSON.parse(readFileSync(path, "utf8")), path);
}

export const ANTHROPIC_MESSAGES_PACT = loadPact("anthropic-messages.pact.json");
export const OPENAI_COMPATIBLE_CHAT_PACT = loadPact(
	"openai-compatible-chat.pact.json",
);

export function trackPactWorlds(pact: PactDocument): () => PactWorld {
	const worlds: PactWorld[] = [];
	afterEach(() => {
		for (const finished of worlds.splice(0)) {
			expect(finished.countUnmatched()).toBe(0);
			expect(finished.fidelityViolations()).toEqual([]);
		}
	});
	return () => {
		const world = pactBackedTransport(pact);
		worlds.push(world);
		return world;
	};
}
