import type {
	PactDocument,
	PactInteraction,
} from "@hobo/testing-contract-harness";
import { describe, expect, it } from "vitest";
import {
	type PactLifecycle,
	PactLifecycleError,
	pactBackedTransport,
} from "../src/index.js";

const LIST = "GET /records";
const CREATE = "POST /records";

const emptyList: PactInteraction = {
	description: "list records empty",
	request: { method: "GET", path: "/records" },
	response: { status: 200, body: { records: [] } },
};

const fullList: PactInteraction = {
	description: "list records full",
	request: { method: "GET", path: "/records" },
	response: { status: 200, body: { records: [{ id: "rec1" }] } },
};

const create: PactInteraction = {
	description: "create record",
	request: { method: "POST", path: "/records" },
	response: { status: 201, body: { id: "rec1" } },
};

function pactOf(interactions: readonly PactInteraction[]): PactDocument {
	return {
		consumer: { name: "consumer" },
		provider: { name: "provider" },
		interactions,
		metadata: { pactSpecification: { version: "3.0.0" } },
	};
}

const lifecycle: PactLifecycle = {
	initial: "absent",
	created: "present",
	creates: [CREATE],
	answers: {
		absent: { [LIST]: "list records empty" },
		present: { [LIST]: "list records full" },
	},
	transitions: { [CREATE]: "present" },
};

describe("pactBackedTransport lifecycle descriptions", () => {
	it("refuses two different interactions that share a description", () => {
		const conflicting = pactOf([
			emptyList,
			{ ...fullList, description: emptyList.description },
			create,
		]);
		expect(() => pactBackedTransport(conflicting, { lifecycle })).toThrow(
			PactLifecycleError,
		);
		expect(() => pactBackedTransport(conflicting, { lifecycle })).toThrow(
			/two different interactions share the description "list records empty"/u,
		);
	});

	it("accepts an interaction recorded twice with identical content", async () => {
		const world = pactBackedTransport(
			pactOf([emptyList, { ...emptyList }, fullList, create]),
			{ lifecycle },
		);
		const before = await world.fetchImpl("https://provider.test/records");
		expect(await before.json()).toEqual({ records: [] });
		await world.fetchImpl("https://provider.test/records", { method: "POST" });
		const after = await world.fetchImpl("https://provider.test/records");
		expect(await after.json()).toEqual({ records: [{ id: "rec1" }] });
	});
});
