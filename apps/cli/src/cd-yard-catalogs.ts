import { AsyncLocalStorage } from "node:async_hooks";
import type {
	PlannerRegistry,
	ResolvedDeploymentSet,
} from "@hobo/control-plane";
import type {
	CatalogAuthority,
	PlanningScope,
	SuppliedProvider,
} from "@hobo/control-plane/catalogs";
import { APPLICATION_PROVIDER } from "./cd-application.js";
import type { YardRoute } from "./cd-yard-routes.js";

import { isJsonObject, isJsonString } from "./json.js";

export type YardCatalogs = Pick<CatalogAuthority, "planning"> &
	Readonly<{
		withApplication<T>(
			before: ResolvedDeploymentSet | undefined,
			plan: () => Promise<T>,
		): Promise<T>;
		yardRefusals(
			scope: Omit<PlanningScope, "running">,
			running: ReadonlyMap<string, SuppliedProvider>,
			selected: ReadonlyMap<string, SuppliedProvider>,
		): Promise<readonly string[]>;
	}>;

export function yardCatalogs(
	catalogs: CatalogAuthority,
	registry: PlannerRegistry,
	routes: ReadonlyMap<string, YardRoute> | undefined,
): YardCatalogs {
	const yards = [...(routes?.values() ?? [])].map(
		({ yard }) => yard.providerId,
	);
	const application = new AsyncLocalStorage<string | undefined>();
	const withYards = (base: PlannerRegistry): PlannerRegistry => ({
		...base,
		providers: () => [...new Set([...base.providers(), ...yards])],
	});
	return {
		withApplication(before, plan) {
			const resource = before?.plan.resources.find(
				({ name }) => name === "application",
			);
			const pin = resource?.realizationParameters?.yardBinding;
			const provider =
				isJsonObject(pin) && isJsonString(pin.provider)
					? pin.provider
					: undefined;
			return application.run(provider, plan);
		},
		planning(base, scope) {
			if (yards.length === 0) return catalogs.planning(base, scope);
			const current = scope.running?.get("application");
			if (
				!current ||
				current.organization !== undefined ||
				current.id !== application.getStore()
			)
				return catalogs.planning(withYards(base), scope);
			const running = new Map(scope.running);
			running.set("application", { id: APPLICATION_PROVIDER });
			return catalogs.planning(withYards(base), { ...scope, running });
		},
		async yardRefusals(scope, running, selected) {
			const staying = new Map(
				[...selected].filter(
					([resource, { id }]) => running.get(resource)?.id === id,
				),
			);
			const governed = await catalogs.planning(withYards(registry), {
				...scope,
				running: staying,
			});
			return [...selected].flatMap(([resource, { id }]) => {
				const refused = governed.refusal?.(id, resource);
				return refused === undefined ? [] : [`${resource}: ${refused}`];
			});
		},
	};
}
