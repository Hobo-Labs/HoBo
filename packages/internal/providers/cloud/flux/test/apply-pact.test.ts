import type { JsonValue } from "@hobo/core/json";
import { expect, it } from "vitest";
import pact from "../contracts/provider-flux-boundary.pact.json" with {
	type: "json",
};
import {
	applyFluxDeploy,
	FluxProviderError,
	parseFluxDeploySpec,
} from "../src/index.js";

function answer(body: JsonValue) {
	try {
		return { status: 200, body: applyFluxDeploy(parseFluxDeploySpec(body)) };
	} catch (error) {
		if (!(error instanceof FluxProviderError)) throw error;
		return { status: 400, body: { code: error.code, message: error.message } };
	}
}

it.each(pact.interactions)("$description", ({ request, response }) => {
	expect(answer(request.body)).toEqual(response);
});
