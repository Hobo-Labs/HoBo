import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { CelldConfigError, createCelldRuntimeHost } from "../src/index.js";

type Request = {
	readonly method: string;
	readonly path: string;
	readonly body: Parameters<typeof createCelldRuntimeHost>[0];
};

type Interaction = {
	readonly description: string;
	readonly request: Request;
	readonly response: ReturnType<typeof answer>;
};

const pact: { readonly interactions: readonly Interaction[] } = JSON.parse(
	readFileSync(
		new URL("../contracts/runtime-celld-boundary.pact.json", import.meta.url),
		"utf8",
	),
);

function answer({ method, path, body }: Request) {
	if (`${method} ${path}` !== "POST /runtime-host/doctor")
		throw new Error(`no route for ${path}`);
	try {
		return { status: 200, body: createCelldRuntimeHost(body).doctor };
	} catch (cause) {
		if (!(cause instanceof CelldConfigError)) throw cause;
		return { status: 400, body: { name: cause.name, code: cause.code } };
	}
}

it.each(pact.interactions)("$description", ({ request, response }) => {
	expect(answer(request)).toMatchObject(response);
});
