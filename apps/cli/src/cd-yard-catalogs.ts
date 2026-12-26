import type { PlannerRegistry } from "@hobo/control-plane";
import type {
	CatalogAuthority,
	PlanningScope,
	SuppliedProvider,
} from "@hobo/control-plane/catalogs";
import { APPLICATION_PROVIDER } from "./cd-application.js";
import type { YardRoute } from "./cd-yard-routes.js";

export type YardCatalogs = Pick<CatalogAuthority, "planning"> &
	Readonly<{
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
	const offered = new Set(registry.providers());
	const withYards = (base: PlannerRegistry): PlannerRegistry => ({
		...base,
		providers: () => [...new Set([...base.providers(), ...yards])],
	});
	return {
		planning(base, scope) {
			if (yards.length === 0) return catalogs.planning(base, scope);
			const running = new Map<string, SuppliedProvider>();
			for (const [resource, supplied] of scope.running ?? [])
				running.set(
					resource,
					supplied.organization === undefined && !offered.has(supplied.id)
						? { id: APPLICATION_PROVIDER }
						: supplied,
				);
			return catalogs.planning(withYards(base), {
				...scope,
				...(scope.running && { running }),
			});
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
