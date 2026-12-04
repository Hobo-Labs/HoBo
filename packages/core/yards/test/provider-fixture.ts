import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { configureYard } from "../src/index.js";
import type { Yard } from "../src/inventory.js";

type TeamEndpoint = Resource<
	"Team.Endpoint",
	{ endpoint: string },
	{ url: string }
>;
const TeamEndpoint = Resource<TeamEndpoint>("Team.Endpoint");

export function withEndpoint(catalog: Yard) {
	return configureYard(catalog, {
		providers: () =>
			Provider.succeed(TeamEndpoint, {
				reconcile: ({ news }) => Effect.succeed({ url: news.endpoint }),
				delete: () => Effect.void,
			}),
		mappings: {
			api: {
				build: (endpoint: string) =>
					Effect.gen(function* () {
						const service = yield* TeamEndpoint("Endpoint", { endpoint });
						return {
							primary: service,
							resources: [service],
							boundDependencies: [],
						};
					}),
			},
		},
	});
}
