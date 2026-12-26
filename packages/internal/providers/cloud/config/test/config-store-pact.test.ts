import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import {
	type ConfigStore,
	type ConfigValue,
	linkConfigStoreIfImported,
} from "../src/index.js";

type Entry = Parameters<ConfigStore["put"]>[1] & { readonly key: string };

type Interaction = {
	readonly description: string;
	readonly providerStates: readonly {
		readonly params: { readonly entries: readonly Entry[] };
	}[];
	readonly request: { readonly query: { readonly key: string } };
	readonly response: { readonly status: number; readonly body?: ConfigValue };
};

const pact: { readonly interactions: readonly Interaction[] } = JSON.parse(
	readFileSync(
		new URL("../contracts/provider-config-boundary.pact.json", import.meta.url),
		"utf8",
	),
);

it.each(pact.interactions)(
	"$description",
	({ providerStates, request, response }) => {
		const store = linkConfigStoreIfImported({
			imports: ["wasi:config/store@0.2.0"],
		});
		if (store === undefined) throw new Error("the config store is not linked");
		for (const { params } of providerStates)
			for (const { key, ...input } of params.entries) store.put(key, input);

		const body = store.get(request.query.key);
		expect({ status: body === undefined ? 404 : 200, body }).toEqual(response);
	},
);
