import { configureYard } from "@hobo/stations/yard";
import { yard } from "@hobo/yards/catalog";
import { Exec, providers } from "alchemy/Command";
import * as Effect from "effect/Effect";
import { LOCAL_HOST_PROVIDER_ID } from "../../src/local-host.js";

export function placementYard(
	id = "local",
	provider: string = LOCAL_HOST_PROVIDER_ID,
	componentHosts: readonly string[] = provider === LOCAL_HOST_PROVIDER_ID ||
	provider === "local"
		? ["local", "oci", "wasm"]
		: [],
) {
	return configureYard(
		yard(id.replace(/^yard:/u, ""), { provider, componentHosts }),
		{
			mappings: {
				command: {
					build: () =>
						Effect.gen(function* () {
							const runtime = yield* Exec("NodeVersion", {
								command: "node --version",
							});
							return {
								primary: runtime,
								resources: [runtime],
								boundDependencies: [],
							};
						}),
				},
			},
			providers,
		},
	);
}
