import { CAMP_PROVIDER_SELECTION_FORBIDDEN, camp } from "@hobo/camps";
import { expect, it } from "vitest";
import pact from "../contracts/pacts/yard-camp-scope.pact.json" with {
	type: "json",
};
import { yard } from "../src/inventory.js";

type ComposeRequest = (typeof pact.interactions)[number]["request"];

function answer({ method, path, body }: ComposeRequest) {
	expect(`${method} ${path}`).toBe("POST /yards/compose");
	const camps = body.camps.map(({ name, envType, ...claim }) => ({
		...camp(name, { envType }),
		...claim,
	}));
	try {
		return {
			status: 200,
			body: yard(body.name, { provider: body.provider, camps }),
		};
	} catch (error) {
		if (
			!(error instanceof Error && "code" in error) ||
			error.code !== CAMP_PROVIDER_SELECTION_FORBIDDEN
		)
			throw error;
		return { status: 422, body: { code: error.code } };
	}
}

it.each(pact.interactions)("$description", ({ request, response }) => {
	expect(answer(request)).toMatchObject(response);
});
