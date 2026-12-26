import { readFileSync } from "node:fs";
import type {
	BindingResolverPort,
	ResolvedBinding,
	ResourceId,
} from "@hobo/core";
import { expect, it } from "vitest";
import { attachCampToYard, camp, resolveLocalBindings } from "../src/index.js";

type Lookup = Readonly<{ resourceId: ResourceId; property: string }>;
type ResolverContract = Readonly<{
	interactions: readonly Readonly<{
		description: string;
		request: Readonly<{ body: Lookup }>;
		response: Readonly<{ body: ResolvedBinding }>;
	}>[];
}>;

const pact: ResolverContract = JSON.parse(
	readFileSync(
		new URL(
			"../contracts/pacts/local-runtime-binding-resolver.pact.json",
			import.meta.url,
		),
		"utf8",
	),
);
const LOCAL_CAMP = attachCampToYard(camp("dev", { envType: "development" }), {
	yardId: "local",
	providerId: "local",
});

it.each(pact.interactions)("$description", async ({ request, response }) => {
	const { resourceId, property } = request.body;
	const asked: Lookup[] = [];
	const runtimeLocal: BindingResolverPort = {
		async resolve(askedId, askedProperty) {
			asked.push({ resourceId: askedId, property: askedProperty });
			return response.body;
		},
	};

	const env = await resolveLocalBindings(
		{
			schema: "hobo.manifest/v1",
			resources: {
				api: {
					type: "api.v1",
					env: { DATABASE_URL: `{${resourceId}.${property}}`, PORT: "8080" },
				},
			},
		},
		LOCAL_CAMP,
		runtimeLocal,
	);

	expect(asked).toEqual([request.body]);
	expect(env).toEqual({ DATABASE_URL: response.body.value, PORT: "8080" });
});
