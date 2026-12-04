import { camp } from "@hobo/camps";
import { configureYard, type Yard } from "@hobo/yards";
import { yard } from "@hobo/yards/catalog";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";

type Link = Resource<"Junction.Link", { region: string }, { region: string }>;
const Link = Resource<Link>("Junction.Link");

export function makeYard(name: string, providerId: string): Yard {
	const dev = camp("dev", {
		envType: "development",
		require: ["managed-http-runtime"],
		runtimeRequirements: ["local"],
	});
	return configureYard(
		yard(name, {
			provider: providerId,
			regions: ["local"],
			camps: [dev],
		}),
		{
			providers: () =>
				Provider.succeed(Link, {
					reconcile: ({ news }) => Effect.succeed(news),
					delete: () => Effect.void,
				}),
			mappings: {
				link: {
					build: (region: string) =>
						Effect.gen(function* () {
							const link = yield* Link("link", { region });
							return {
								primary: link,
								resources: [link],
								boundDependencies: [],
							};
						}),
				},
			},
		},
	);
}
