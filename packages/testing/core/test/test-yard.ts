import { configureYard } from "@hobo/yards";
import { Resource } from "alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";

type Service = Resource<"Harness.Service", { name: string }, { name: string }>;
const Service = Resource<Service>("Harness.Service");

export const testYard = configureYard({
	name: "test-yard",
	mappings: {
		service: {
			build(name: string) {
				return Effect.gen(function* () {
					const primary = yield* Service(name, { name });
					return { primary, resources: [primary], boundDependencies: [] };
				});
			},
		},
	},
	providers: () =>
		Provider.succeed(Service, {
			reconcile: ({ news }) => Effect.succeed({ name: news.name }),
			delete: () => Effect.void,
		}),
});
