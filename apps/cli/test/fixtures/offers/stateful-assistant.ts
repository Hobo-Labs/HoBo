import { recipeTemplates } from "@hobo/cloud-defaults/deployment-recipes";
import { registerProviderYard } from "@hobo/yards";
import { composeYard } from "@hobo/yards/catalog";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

function planningYard(
	name: string,
	provider: string,
	primitive: "api" | "kv" | "web",
	productDefinitionId: string,
) {
	return registerProviderYard(
		composeYard(name, { provider, regions: [], bindings: [] }),
		{
			mappings: {
				[primitive]: {
					productDefinitionId,
					build: () => Effect.die("an offer must not provision a resource"),
				},
			},
			providers: () => Layer.empty,
		},
	);
}

const {
	yards: [host],
	placements: [server],
	...report
} = recipeTemplates.netlifyGeneratedReport(
	planningYard("site", "netlify", "web", "netlify.anonymous-static-site/v1"),
);
const {
	yards: [, store],
	placements: [, files],
	delivers,
} = recipeTemplates.liveLeaderboard(
	planningYard(
		"edge",
		"cloudflare",
		"api",
		"cloudflare.temporary-workers-api/v1",
	),
	planningYard("cache", "upstash", "kv", "upstash.temporary-redis/v1"),
);

export default [
	{
		...report,
		id: "recipe.fixture.stateful-assistant/v1",
		displayName: "Stateful assistant",
		description: "A server with its files in a separate durable store.",
		yards: [host, store],
		placements: [
			{ ...server, capabilityRef: "server" },
			{ ...files, capabilityRef: "files" },
		],
		delivers: { ...delivers, realtime: "none" },
	},
];
