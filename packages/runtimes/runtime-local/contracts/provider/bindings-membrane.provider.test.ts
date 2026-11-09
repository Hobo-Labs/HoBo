import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { STANDARD_CONNECTIVITY } from "@hobo/bindings";
import { queue as queueResource } from "@hobo/bindles";
import { capability } from "@hobo/core";

import {
	BindingError,
	type BindingRequestInput,
	createBindingsMembrane,
	createLocalQueueEngine,
	type LocalBindingEngine,
	type QueueOperation,
} from "../../src/index.js";
import { createRuntimeLocalQueueClock } from "../../src/replay.js";

const pact = JSON.parse(
	readFileSync(
		join(
			dirname(fileURLToPath(import.meta.url)),
			"../bindings-membrane.pact.json",
		),
		"utf8",
	),
);

const STATUS_BY_CODE = {
	BINDING_REQUEST_INVALID: 400,
	BINDING_PROJECTION_INVALID: 422,
	BINDING_ALIAS_DUPLICATE: 409,
	BINDING_GRANULARITY_CONTRADICTION: 409,
	BINDING_OPERATION_UNKNOWN: 422,
	BINDING_ENGINE_UNAVAILABLE: 503,
};

function toRequest(body: {
	alias: string;
	bindingProfileRef: string;
	connectivityProjection: string;
	allow: string[];
	operations: QueueOperation[];
}): BindingRequestInput {
	const connectivity = STANDARD_CONNECTIVITY.find(
		(c) => c.projection === body.connectivityProjection,
	);
	assert.ok(connectivity, body.connectivityProjection);
	return {
		alias: body.alias,
		binding: {
			schemaVersion: "hobo.capability-binding/v1",
			id: "binding-pact",
			resourceRef: queueResource("jobs").toDescriptor().stableId,
			capabilityProfileRef: capability.queue.atLeastOnce,
			bindingProfileRef: body.bindingProfileRef,
			type: "queue",
			endpoints: [
				{ protocol: "https", addressRef: { host: "localhost", tls: false } },
			],
			renewable: false,
			rotationSupported: false,
			revocationSupported: false,
			producerEvidenceRef: "evidence:pact",
		},
		connectivity: {
			...connectivity,
			consumesBindingProfiles: [body.bindingProfileRef],
		},
		allow: body.allow,
		operations: body.operations,
	};
}

test("provider verifies all bindings-membrane pact interactions", async () => {
	for (const interaction of pact.interactions) {
		const body = interaction.request.body;
		const base = createLocalQueueEngine(createRuntimeLocalQueueClock().queue);
		const engine: LocalBindingEngine =
			body.engine === "malformed" ? { ...base, create: () => ({}) } : base;
		const membrane = createBindingsMembrane({ engines: [engine] });
		const requests = [toRequest(body)];
		if (interaction.description.includes("duplicate")) {
			requests.push(toRequest(body));
		}
		const expected = interaction.response;
		try {
			const { bindings } = await membrane.activate(requests);
			assert.equal(expected.status, 200, interaction.description);
			for (const [alias, clientSpec] of Object.entries<{
				operations: string[];
			}>(expected.body.clients)) {
				const client = bindings[alias];
				assert.deepEqual(
					Object.keys(client ?? {}).sort(),
					clientSpec.operations,
				);
			}
		} catch (error) {
			assert.ok(error instanceof BindingError, interaction.description);
			assert.equal(error.code, expected.body.code, interaction.description);
			assert.equal(STATUS_BY_CODE[error.code], expected.status);
		}
	}
});
