import { readFileSync } from "node:fs";
import { MessagingCapabilityError, MessagingParseError } from "@hobo/core";
import { type JsonValue, parseJsonValue } from "@hobo/core/json";
import { expect, it } from "vitest";
import { createKafkaProvider } from "../src/index.js";

type RealizeRequest = {
	readonly path: "/providers/kafka/realize";
	readonly body: {
		readonly cluster?: JsonValue;
		readonly topics?: readonly JsonValue[];
	};
};

type ManifestRequest = {
	readonly path: "/.well-known/capability-manifest/index.json";
};

type Interaction = {
	readonly description: string;
	readonly request: RealizeRequest | ManifestRequest;
	readonly response: { readonly status: number; readonly body: JsonValue };
};

const pact: { readonly interactions: readonly Interaction[] } = JSON.parse(
	readFileSync(
		new URL("../contracts/provider-kafka-boundary.pact.json", import.meta.url),
		"utf8",
	),
);

const provider = createKafkaProvider({ env: {} });

function answer(request: Interaction["request"]) {
	try {
		return {
			status: 200,
			body:
				request.path === "/providers/kafka/realize"
					? provider.realize(request.body)
					: parseJsonValue(provider.capabilityManifest()[request.path]),
		};
	} catch (error) {
		if (error instanceof MessagingParseError)
			return {
				status: 400,
				body: { code: error.code, message: error.message },
			};
		if (error instanceof MessagingCapabilityError)
			return {
				status: 422,
				body: { code: error.code, message: error.message },
			};
		throw error;
	}
}

it.each(pact.interactions)("$description", ({ request, response }) => {
	expect(answer(request)).toEqual(response);
});
