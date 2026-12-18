import { readFileSync } from "node:fs";
import { fromJsonString, toJson } from "@bufbuild/protobuf";
import { expect, it } from "vitest";
import { parseNetwork } from "../src/_generated/cue/data_models/parse.js";
import { NetworkSchema } from "../src/_generated/routing_pb.js";
import { route } from "../src/index.js";

const pact = JSON.parse(
	readFileSync(
		new URL("../contracts/pacts/network.pact.json", import.meta.url),
		"utf8",
	),
);
it("preserves the network pact through the Protobuf and CUE boundary", () => {
	for (const item of pact.interactions) {
		const body = parseNetwork(item.request.body);
		const result = route(body);
		expect(result.status).toEqual(item.response.body.status);
		expect(result.plan?.expectedMicros).toEqual(
			item.response.body.expectedMicros,
		);
		expect(
			toJson(
				NetworkSchema,
				fromJsonString(NetworkSchema, JSON.stringify(body)),
				{ alwaysEmitImplicit: true },
			),
		).toEqual(body);
	}
});

it("refuses a network that names one resource twice, identical or not", () => {
	const body = parseNetwork(pact.interactions[0].request.body);
	const [resource] = body.resources;
	const conflicting = { ...resource, capacity: resource.capacity + 1 };
	for (const duplicate of [resource, conflicting])
		expect(() =>
			route({ ...body, resources: [...body.resources, duplicate] }),
		).toThrow("duplicate routing identifier");
});
