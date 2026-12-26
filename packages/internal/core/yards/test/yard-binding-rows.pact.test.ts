import { expect, it } from "vitest";
import pact from "../contracts/pacts/yard-binding-rows.pact.json" with {
	type: "json",
};
import { YardBindingError, yardToContract } from "../src/index.js";
import { yard } from "../src/inventory.js";

type BindingRequest = (typeof pact.interactions)[number]["request"];

function answer({ method, path, body }: BindingRequest) {
	expect(`${method} ${path}`).toBe("POST /yards/bindings/parse");
	const { name, ...config } = body;
	try {
		return { status: 200, body: yardToContract(yard(name, config)) };
	} catch (error) {
		if (!(error instanceof YardBindingError)) throw error;
		return {
			status: 422,
			body: { code: error.code, profile: error.profile },
		};
	}
}

it.each(pact.interactions)("$description", ({ request, response }) => {
	expect(answer(request)).toMatchObject(response);
});
