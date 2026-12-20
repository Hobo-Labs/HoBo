import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { HttpTransport, TransportRequest } from "@hobo/core";
import { isJsonArray, isJsonObject, isJsonString } from "@hobo/core/json-value";
import { parsePactDocument } from "@hobo/testing-contract-harness";
import {
	type PactLifecycle,
	type PactWorld,
	pactBackedTransport,
} from "@hobo/testing-core";

const HOSTINGER_API_PACT_PATH = fileURLToPath(
	new URL("../../contracts/provider-hostinger-api.pact.json", import.meta.url),
);
const HOSTINGER_API_PACT_JSON = JSON.parse(
	readFileSync(HOSTINGER_API_PACT_PATH, "utf8"),
);

function providerStatesOf<Entry>(entry: Entry): readonly string[] {
	if (!isJsonObject(entry) || !isJsonArray(entry.providerStates)) return [];
	return entry.providerStates.flatMap((state) =>
		isJsonObject(state) && isJsonString(state.name) ? [state.name] : [],
	);
}

export const HOSTINGER_API_PROVIDER_STATES: ReadonlySet<string> = new Set(
	(isJsonArray(HOSTINGER_API_PACT_JSON.interactions)
		? HOSTINGER_API_PACT_JSON.interactions
		: []
	).flatMap(providerStatesOf),
);

export interface HostingerApiWorld {
	readonly transport: HttpTransport;
	readonly requests: readonly TransportRequest[];
	readonly world: PactWorld;
}

const opened: PactWorld[] = [];

export function hostingerApiWorld(
	states: readonly string[],
	lifecycle?: PactLifecycle,
): HostingerApiWorld {
	for (const state of states) {
		if (!HOSTINGER_API_PROVIDER_STATES.has(state))
			throw new Error(`the Hostinger API pact has no provider state ${state}`);
	}
	const wanted = new Set(states);
	const interactions = (
		isJsonArray(HOSTINGER_API_PACT_JSON.interactions)
			? HOSTINGER_API_PACT_JSON.interactions
			: []
	).filter((entry) =>
		providerStatesOf(entry).some((state) => wanted.has(state)),
	);
	const pact = parsePactDocument(
		{
			consumer: HOSTINGER_API_PACT_JSON.consumer,
			provider: HOSTINGER_API_PACT_JSON.provider,
			metadata: HOSTINGER_API_PACT_JSON.metadata,
			interactions,
		},
		`${HOSTINGER_API_PACT_PATH} [${states.join(", ")}]`,
	);
	const world = pactBackedTransport(pact, lifecycle ? { lifecycle } : {});
	opened.push(world);
	const requests: TransportRequest[] = [];
	return {
		world,
		requests,
		transport: async (request) => {
			requests.push(request);
			return world.transport(request);
		},
	};
}

export function finishedHostingerApiWorlds(): readonly PactWorld[] {
	return opened.splice(0);
}
