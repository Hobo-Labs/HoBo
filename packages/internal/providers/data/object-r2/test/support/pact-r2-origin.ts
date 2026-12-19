import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parsePactDocument } from "@hobo/testing-contract-harness";
import {
	type PactLifecycle,
	type PactWorld,
	pactBackedTransport,
} from "@hobo/testing-core";
import { afterEach, expect } from "vitest";

const R2_ORIGIN_PACT_PATH = fileURLToPath(
	new URL("../../contracts/pacts/r2-origin.pact.json", import.meta.url),
);
export const R2_ORIGIN_PACT = parsePactDocument(
	JSON.parse(readFileSync(R2_ORIGIN_PACT_PATH, "utf8")),
	R2_ORIGIN_PACT_PATH,
);

const OBJECT = "/hobo-ci-cache/state/key";
const READ = `GET ${OBJECT}`;
const WRITE = `PUT ${OBJECT}`;

export const CREATE_LIFECYCLE: PactLifecycle = {
	initial: "absent",
	created: "created",
	creates: [WRITE],
	identity: "client-supplied",
	answers: {
		absent: { [READ]: "a missing object reads as absent" },
		created: { [READ]: "an existing object has its body and a strong ETag" },
	},
	transitions: { [WRITE]: "created" },
};

export const UPDATE_LIFECYCLE: PactLifecycle = {
	initial: "created",
	created: "created",
	creates: [],
	identity: "client-supplied",
	answers: {
		created: { [READ]: "an existing object has its body and a strong ETag" },
		updated: {
			[READ]: "an updated object has its new body and a new strong ETag",
		},
	},
	transitions: { [WRITE]: "updated" },
};

const worlds: PactWorld[] = [];
afterEach(() => {
	for (const finished of worlds.splice(0)) {
		expect(finished.countUnmatched()).toBe(0);
		expect(finished.fidelityViolations()).toEqual([]);
	}
});

export function r2Origin(lifecycle: PactLifecycle): PactWorld {
	const world = pactBackedTransport(R2_ORIGIN_PACT, { lifecycle });
	worlds.push(world);
	return world;
}
