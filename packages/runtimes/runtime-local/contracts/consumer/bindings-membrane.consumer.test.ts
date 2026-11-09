import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { STANDARD_CONNECTIVITY } from "@hobo/bindings";
import { capability, type JsonValue } from "@hobo/core";

import {
	BindingError,
	type BindingRequestInput,
	createBindingsMembrane,
	createLocalQueueEngine,
	createRuntimeLocalComponentHost,
	type ErasedBindings,
	type LocalBindingEngine,
	QUEUE_OPERATIONS,
	type QueueOperation,
} from "../../src/index.js";
import { createRuntimeLocalQueueClock } from "../../src/replay.js";

/**
 * Consumer-driven: the named consumer (RuntimeLocalComponentHost) invokes the
 * real membrane through its activation seam for every pact interaction, and
 * the observed outcome must match the pact response. Regenerating the pact
 * expectations from anywhere but this file is a contract change.
 *
 * SAFETY: the parsed file is the checked-in pact document owned by this
 * layer; the assertion only names the fields this consumer reads, and every
 * value taken from it is re-validated below (registered connectivity,
 * queue-operation membership) before reaching the membrane.
 */
const pact = JSON.parse(
	readFileSync(
		join(
			dirname(fileURLToPath(import.meta.url)),
			"../bindings-membrane.pact.json",
		),
		"utf8",
	),
) as {
	consumer: { name: string };
	provider: { name: string };
	interactions: Array<{
		description: string;
		request: {
			path: string;
			body: {
				alias: string;
				bindingProfileRef: string;
				connectivityProjection: string;
				engine: string;
				allow: string[];
				operations: string[];
			};
		};
		response: {
			status: number;
			body: {
				code?: string;
				clients?: Record<string, { operations: string[] }>;
			};
		};
	}>;
};

function connectivityFor(body: {
	connectivityProjection: string;
	bindingProfileRef: string;
}) {
	const found = STANDARD_CONNECTIVITY.find(
		(c) => c.projection === body.connectivityProjection,
	);
	assert.ok(found, `connectivity ${body.connectivityProjection} registered`);
	return body.connectivityProjection === "in-process"
		? found
		: { ...found, consumesBindingProfiles: [body.bindingProfileRef] };
}

function toRequest(body: {
	alias: string;
	bindingProfileRef: string;
	connectivityProjection: string;
	allow: string[];
	operations: string[];
}): BindingRequestInput {
	return {
		alias: body.alias,
		binding: {
			schemaVersion: "hobo.capability-binding/v1",
			id: "binding-jobs",
			resourceRef: "resource:jobs",
			capabilityProfileRef: capability.queue.atLeastOnce,
			bindingProfileRef: body.bindingProfileRef,
			type: "queue",
			endpoints: [
				{ protocol: "https", addressRef: { host: "localhost", tls: false } },
			],
			renewable: false,
			rotationSupported: false,
			revocationSupported: false,
			producerEvidenceRef: "evidence:local",
		},
		connectivity: connectivityFor(body),
		allow: body.allow,
		operations: toOperations(body.operations),
	};
}

// Narrow pact strings to the queue-operation union by membership, failing
// loudly on any name the membrane could never serve (canonical order is
// fine: activation treats operations as a set).
function toOperations(requested: string[]): QueueOperation[] {
	const known = QUEUE_OPERATIONS.filter((op) => requested.includes(op));
	assert.equal(
		known.length,
		requested.length,
		`pact operations are queue operations: ${requested.join(", ")}`,
	);
	return known;
}

interface SeenCtx {
	operations?: string[];
}

function component(seen: SeenCtx, alias: string) {
	return {
		parsed: true as const,
		id: "consumer",
		imports: [],
		exports: {
			"wasi:http/incoming-handler@0.2.0": {
				// SAFETY: ComponentExport takes JsonValue args; the host passes (request, ctx).
				handle: (async (
					_request: JsonValue,
					ctx: { bindings: ErasedBindings },
				) => {
					seen.operations = Object.keys(ctx.bindings[alias] ?? {}).sort();
					return { status: 200, headers: [], body: "ok" };
				}) as never,
			},
		},
	};
}

test("component host expectations hold against the real membrane (pact-driven)", async () => {
	assert.equal(pact.consumer.name, "RuntimeLocalComponentHost");
	assert.equal(pact.provider.name, "BindingsMembrane");
	for (const interaction of pact.interactions) {
		assert.equal(interaction.request.path, "/bindings/activate");
		const { body } = interaction.request;
		const qc = createRuntimeLocalQueueClock();
		const base = createLocalQueueEngine(qc.queue);
		const engine: LocalBindingEngine =
			body.engine === "malformed" ? { ...base, create: () => ({}) } : base;
		const host = createRuntimeLocalComponentHost({
			appendEvent: () => {},
			bindings: createBindingsMembrane({ engines: [engine] }),
		});
		const requests = [toRequest(body)];
		if (interaction.description.includes("duplicate")) {
			requests.push(toRequest(body));
		}
		const seen: SeenCtx = {};
		const expected = interaction.response;
		try {
			await host.activateComponent(component(seen, body.alias), requests);
			assert.equal(expected.status, 200, interaction.description);
			await host.handleHttp("consumer", {
				method: "GET",
				path: "/",
				headers: [],
				body: "",
			});
			const clients = expected.body.clients ?? {};
			assert.deepEqual(
				seen.operations,
				clients[body.alias]?.operations,
				interaction.description,
			);
		} catch (error) {
			assert.ok(error instanceof BindingError, interaction.description);
			assert.equal(error.code, expected.body.code, interaction.description);
			assert.equal(host.lifecycle("consumer").state, "missing");
		}
	}
});
