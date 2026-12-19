import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
	isJsonArray,
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
	parseJsonObject,
} from "@hobo/core/json";
import { parsePactDocument } from "@hobo/testing-contract-harness";
import { type PactWorld, pactBackedTransport } from "@hobo/testing-core";
import { afterEach, expect } from "vitest";

export type PactFile =
	| "atproto-oauth.pact.json"
	| "github-actions-oidc.pact.json"
	| "github-oauth.pact.json"
	| "oidc-sign-in.pact.json";

export const PROVIDER_STATES = {
	signingKeys: "the issuer publishes its signing keys",
	signedIdToken: "the provider signs an ID token for the code",
	validCode: "the code is valid",
	refusedCode: "the code is wrong or has expired",
	noDpopNonce: "the server has issued the client no DPoP nonce",
	dpopNonceIssued: "the server issued the client DPoP nonce n-1",
} as const;
export type ProviderState =
	(typeof PROVIDER_STATES)[keyof typeof PROVIDER_STATES];

export type Scenario = Readonly<{
	states?: readonly ProviderState[];
	params?: JsonObject;
}>;

const PROVIDER_STATE_EXPRESSION = /^\$\{([A-Za-z_]+)\}$/u;
const TOP_LEVEL_FIELD = /^\$\.([A-Za-z_]+)$/u;

function objectsIn(value: JsonValue | undefined): readonly JsonObject[] {
	return isJsonArray(value) ? value.filter(isJsonObject) : [];
}

function inScenario(interaction: JsonObject, scenario: Scenario): boolean {
	const states = objectsIn(interaction.providerStates);
	return (
		states.length === 0 ||
		states.some((state) => scenario.states?.some((name) => name === state.name))
	);
}

function generatedResponse(response: JsonObject, params: JsonObject) {
	const generators = isJsonObject(response.generators)
		? response.generators.body
		: undefined;
	if (!isJsonObject(generators) || !isJsonObject(response.body))
		return response;
	const generated = new Map<string, JsonValue>();
	for (const [path, generator] of Object.entries(generators)) {
		const field = TOP_LEVEL_FIELD.exec(path)?.[1];
		const expression =
			isJsonObject(generator) &&
			generator.type === "ProviderState" &&
			isJsonString(generator.expression)
				? PROVIDER_STATE_EXPRESSION.exec(generator.expression)?.[1]
				: undefined;
		if (field === undefined || expression === undefined)
			throw new Error(`unsupported generator at ${path}`);
		const value = Object.hasOwn(params, expression)
			? params[expression]
			: undefined;
		if (value === undefined)
			throw new Error(
				`the scenario does not give the provider-state value ${expression}`,
			);
		generated.set(field, value);
	}
	const body = Object.fromEntries(
		Object.entries(response.body).map(([field, example]) => [
			field,
			generated.get(field) ?? example,
		]),
	);
	return { ...response, body };
}

export function pactWorld(file: PactFile, scenario: Scenario = {}): PactWorld {
	const path = fileURLToPath(
		new URL(`../../contracts/${file}`, import.meta.url),
	);
	const pact = parseJsonObject(readFileSync(path, "utf8"));
	const interactions = objectsIn(pact.interactions)
		.filter((interaction) => inScenario(interaction, scenario))
		.map((interaction) =>
			isJsonObject(interaction.response)
				? {
						...interaction,
						response: generatedResponse(
							interaction.response,
							scenario.params ?? {},
						),
					}
				: interaction,
		);
	return pactBackedTransport(
		parsePactDocument(
			{
				consumer: pact.consumer,
				provider: pact.provider,
				metadata: pact.metadata,
				interactions,
			},
			path,
		),
	);
}

export function trackPactWorlds(): (
	file: PactFile,
	scenario?: Scenario,
) => PactWorld {
	const worlds: PactWorld[] = [];
	afterEach(() => {
		for (const finished of worlds.splice(0)) {
			expect(finished.countUnmatched()).toBe(0);
			expect(finished.fidelityViolations()).toEqual([]);
		}
	});
	return (file, scenario) => {
		const world = pactWorld(file, scenario);
		worlds.push(world);
		return world;
	};
}
