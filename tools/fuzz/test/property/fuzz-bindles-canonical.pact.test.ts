import { expect, it } from "vitest";
import pact from "../../contracts/pacts/fuzz-bindles-canonical.pact.json" with {
	type: "json",
};
import { hashManifest } from "../../src/index.js";

it.each(pact.interactions)("$description", ({ request, response }) => {
	expect(`${request.method} ${request.path}`).toBe("POST /canonical-hash");
	expect({ status: 200, body: { hash: hashManifest(request.body) } }).toEqual(
		response,
	);
});
