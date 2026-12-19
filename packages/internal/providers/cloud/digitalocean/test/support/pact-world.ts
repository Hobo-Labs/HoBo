import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isJsonObject, type JsonObject } from "@hobo/core/json";
import {
	type PactDocument,
	parsePactDocument,
} from "@hobo/testing-contract-harness";
import {
	type PactLifecycle,
	type PactWorld,
	pactBackedTransport,
} from "@hobo/testing-core";
import { expect } from "vitest";

export const DIGITALOCEAN_PACT_TOKEN =
	"dop_v1_fakepersonalaccesstoken0123456789abcdef";

function loadPact(name: string): PactDocument {
	const path = fileURLToPath(
		new URL(`../../contracts/${name}.pact.json`, import.meta.url),
	);
	return parsePactDocument(JSON.parse(readFileSync(path, "utf8")), path);
}

export const DIGITALOCEAN_API_PACT = loadPact("provider-digitalocean-api");
export const DIGITALOCEAN_FUNCTIONS_PACT = loadPact(
	"provider-digitalocean-functions",
);
export const DIGITALOCEAN_SPACES_PACT = loadPact(
	"provider-digitalocean-spaces",
);

export function pactInState(pact: PactDocument, state: string): PactDocument {
	const interactions = pact.interactions.filter((interaction) =>
		interaction.description.startsWith(`${state}: `),
	);
	if (interactions.length === 0)
		throw new Error(`the pact records no interaction in state ${state}`);
	return { ...pact, interactions };
}

const worlds: PactWorld[] = [];

export function digitaloceanWorld(
	state: string,
	options: {
		readonly pact?: PactDocument;
		readonly lifecycle?: PactLifecycle | undefined;
	} = {},
): PactWorld {
	const world = pactBackedTransport(
		pactInState(options.pact ?? DIGITALOCEAN_API_PACT, state),
		options.lifecycle === undefined ? {} : { lifecycle: options.lifecycle },
	);
	worlds.push(world);
	return world;
}

export function createdOnce(input: {
	readonly create: string;
	readonly list: string;
	readonly afterCreate: string;
	readonly identity?: PactLifecycle["identity"];
}): PactLifecycle {
	return {
		initial: "absent",
		created: "created",
		creates: [input.create],
		identity: input.identity ?? "provider-minted",
		transitions: { [input.create]: "created" },
		answers: { created: { [input.list]: input.afterCreate } },
	};
}

export function changedBy(input: {
	readonly write: string;
	readonly list: string;
	readonly afterWrite: string;
}): PactLifecycle {
	return {
		initial: "before",
		created: "before",
		creates: [],
		transitions: { [input.write]: "after" },
		answers: { after: { [input.list]: input.afterWrite } },
	};
}

export function assertWorldsHonouredThePact(): void {
	for (const finished of worlds.splice(0)) {
		expect(finished.countUnmatched()).toBe(0);
		expect(finished.fidelityViolations()).toEqual([]);
	}
}

export function bodyOf(world: PactWorld, index: number): JsonObject {
	const body = world.calls[index]?.body;
	if (!isJsonObject(body))
		throw new Error(`call ${index} carried no JSON object body`);
	return body;
}
