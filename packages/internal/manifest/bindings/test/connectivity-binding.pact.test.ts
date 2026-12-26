import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import {
	createConnectivityRegistry,
	parseCapabilityBinding,
	parseSecretRef,
	SecretRefError,
} from "../src/index.js";

const pact = JSON.parse(
	readFileSync(
		new URL(
			"../contracts/pacts/connectivity-binding.pact.json",
			import.meta.url,
		),
		"utf8",
	),
);

function answer(body: () => object) {
	try {
		return { status: 200, body: body() };
	} catch (cause) {
		if (!(cause instanceof SecretRefError)) throw cause;
		return { status: 422, body: { name: cause.name, code: cause.code } };
	}
}

it.each(pact.interactions)("$description", ({ request, response }) => {
	const routes = new Map([
		[
			"POST /bindings/parse",
			() => parseCapabilityBinding(request.body, parseSecretRef),
		],
		[
			"POST /connectivity/resolve",
			() =>
				createConnectivityRegistry(request.body.implementations).resolve(
					request.body.query,
				),
		],
	]);
	const route = routes.get(`${request.method} ${request.path}`);
	if (!route) throw new Error(`no route for ${request.path}`);
	expect(answer(route)).toStrictEqual(response);
});
