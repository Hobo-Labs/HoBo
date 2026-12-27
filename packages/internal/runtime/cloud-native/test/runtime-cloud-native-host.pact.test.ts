import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import {
	type CloudNativeRuntimeHostOptions,
	createCloudNativeRuntimeHost,
} from "../src/index.js";

type Request = {
	method: string;
	path: string;
	body: CloudNativeRuntimeHostOptions;
};

type Interaction = {
	readonly description: string;
	readonly request: Request;
	readonly response: Awaited<ReturnType<typeof answer>>;
};

const pact: { readonly interactions: readonly Interaction[] } = JSON.parse(
	readFileSync(
		new URL(
			"../contracts/runtime-cloud-native-host.pact.json",
			import.meta.url,
		),
		"utf8",
	),
);

async function answer({ method, path, body }: Request) {
	if (`${method} ${path}` !== "POST /runtime-host/ensure")
		throw new Error(`no route for ${method} ${path}`);
	return {
		status: 200,
		body: await createCloudNativeRuntimeHost(body).ensure({ hoboHome: "" }),
	};
}

it.each(pact.interactions)("$description", async ({ request, response }) => {
	expect(await answer(request)).toMatchObject(response);
});
