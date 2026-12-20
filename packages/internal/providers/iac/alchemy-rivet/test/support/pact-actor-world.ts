import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";
import {
	type PactDocument,
	type PactInteraction,
	parsePactDocument,
} from "@hobo/testing-contract-harness";
import {
	type PactLifecycle,
	type PactWorld,
	pactBackedTransport,
} from "@hobo/testing-core";
import { afterEach, expect, onTestFinished, vi } from "vitest";

function loadPact(file: string): PactDocument {
	const path = fileURLToPath(
		new URL(`../../contracts/pacts/${file}`, import.meta.url),
	);
	return parsePactDocument(JSON.parse(readFileSync(path, "utf8")), path);
}

export const KV_ACTOR_PACT = loadPact("rivet-async-kv-actor-http.pact.json");
export const QUEUE_ACTOR_PACT = loadPact("rivet-queue-actor-http.pact.json");
export const PINNED_KV_REQUEST_ID = "00000000-0000-4000-8000-000000000001";

export const KV_STORED_LIFECYCLE: PactLifecycle = {
	initial: "absent",
	created: "stored",
	creates: ["POST /set"],
	identity: "client-supplied",
	answers: {
		stored: {
			"POST /get": "get k after it was set",
			"POST /exists": "exists k after it was set",
		},
	},
	transitions: { "POST /set": "stored", "POST /delete": "absent" },
};

export const QUEUE_ENQUEUED_LIFECYCLE: PactLifecycle = {
	initial: "empty",
	created: "enqueued",
	creates: ["POST /enqueue"],
	identity: "client-supplied",
	answers: {
		enqueued: {
			"POST /enqueue": "enqueue the same message under key again",
		},
	},
	transitions: { "POST /enqueue": "enqueued" },
};

const worlds: PactWorld[] = [];
afterEach(() => {
	for (const finished of worlds.splice(0)) {
		expect(finished.countUnmatched()).toBe(0);
		expect(finished.fidelityViolations()).toEqual([]);
	}
});

export function actorWorld(
	pact: PactDocument,
	lifecycle?: PactLifecycle,
): PactWorld {
	const world = pactBackedTransport(pact, lifecycle ? { lifecycle } : {});
	worlds.push(world);
	return world;
}

export function actorFetch(
	world: PactWorld,
): (path: string, init: RequestInit) => Promise<Response> {
	return (path, init) => world.fetchImpl(`https://actor.test${path}`, init);
}

export function recordedBody(pact: PactDocument, description: string): string {
	const found: PactInteraction | undefined = pact.interactions.find(
		(candidate) => candidate.description === description,
	);
	if (found === undefined)
		throw new Error(`missing interaction ${description}`);
	return JSON.stringify(found.response.body);
}

export function pinKvRequestIds(): void {
	const spy = vi
		.spyOn(crypto, "randomUUID")
		.mockReturnValue(PINNED_KV_REQUEST_ID);
	syncBuiltinESMExports();
	onTestFinished(() => {
		spy.mockRestore();
		syncBuiltinESMExports();
	});
}
