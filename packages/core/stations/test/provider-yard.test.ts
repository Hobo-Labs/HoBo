import { isProviderYard as registeredByWorkspace } from "@hobo/yards/provider-contract";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { expect, it } from "vitest";
import {
	configureYard,
	defineStation,
	isProviderYard,
	yardToContract,
} from "../src/yard.js";

type TeamService = Resource<
	"Team.Service",
	{ endpoint: string },
	{ url: string }
>;
const TeamService = Resource<TeamService>("Team.Service");

it("preserves a third-party provider's mappings through the public authoring entry point", () => {
	const mappings = {
		service: {
			build: (endpoint: string) =>
				Effect.gen(function* () {
					const service = yield* TeamService("service", { endpoint });
					return {
						primary: service,
						resources: [service],
						boundDependencies: [],
					};
				}),
		},
	};
	const provider = configureYard({
		name: "Team host",
		mappings,
		providers: () =>
			Provider.succeed(TeamService, {
				reconcile: ({ news }) => Effect.succeed({ url: news.endpoint }),
				delete: () => Effect.void,
			}),
	});
	const [registered] = defineStation("team", { yards: [provider] }).yards;
	expect(registered).toBe(provider);
	expect(registered?.mappings.service).toBe(mappings.service);
	expect(isProviderYard(provider)).toBe(true);
	expect(registeredByWorkspace(provider)).toBe(true);
	expect(isProviderYard(yardToContract(provider))).toBe(false);
});
