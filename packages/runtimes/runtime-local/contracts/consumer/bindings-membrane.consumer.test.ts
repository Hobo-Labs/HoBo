import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { BINDING_ERROR_CODES } from "../../src/index.js";

const pact = JSON.parse(
	readFileSync(
		join(
			dirname(fileURLToPath(import.meta.url)),
			"../bindings-membrane.pact.json",
		),
		"utf8",
	),
);

test("consumer expectations match bindings-membrane pact fixtures", () => {
	assert.equal(pact.consumer.name, "RuntimeLocalComponentHost");
	assert.equal(pact.provider.name, "BindingsMembrane");
	assert.equal(pact.metadata.pactSpecification.version, "3.0.0");
	assert.equal(pact.interactions.length, 7);
	for (const interaction of pact.interactions) {
		assert.equal(interaction.request.path, "/bindings/activate");
		const { status, body } = interaction.response;
		if (status === 200) {
			assert.ok(body.clients[interaction.request.body.alias]);
		} else {
			// The consumer branches only on codes from the closed union.
			assert.ok(BINDING_ERROR_CODES.includes(body.code), body.code);
		}
	}
});
