/**
 * The route table: which `runs-on` label each class of job should ask for.
 *
 * GitHub binds a label when the job is queued. The planner evaluates
 * representative jobs before any workflow requests that label.
 *
 * A class whose best member is injected, or that has no admitted member at
 * all, stays on its hobo label. Waiting there is the only place a job can
 * still be rescued, because injected capacity can come to it later.
 *
 * The table is constrained by `#FleetRoutes` in
 * `data-models/ci.cue`; a class added here needs a fixture there.
 */

import {
	balanceFleet,
	type FleetBalance,
	type FleetBalanceInput,
	type FleetDemand,
} from "./balance.js";

export type FleetRouteClass = Readonly<{
	/** Key a workflow indexes the table with, for example `pr` or `trunk`. */
	name: string;
	/** Label injected runners serve for this class: `hobo` or `hobo-trunk`. */
	hoboLabel: string;
	/** A representative job of this class that has not been queued yet. */
	demand: Omit<FleetDemand, "id" | "queuedOnLabel">;
}>;

export type FleetRouteTable = Readonly<{
	/** Class name to `runs-on` label. */
	routes: Readonly<Record<string, string>>;
	decisions: Readonly<Record<string, FleetBalance>>;
}>;

const CLASS_NAME = /^[a-z][a-z0-9-]{0,39}$/;
const LABEL = /^[A-Za-z0-9_.-]{1,100}$/;

export function fleetRouteTable(
	input: Omit<FleetBalanceInput, "demand"> & {
		classes: readonly FleetRouteClass[];
	},
): FleetRouteTable {
	const { classes, ...shared } = input;
	const routes: Record<string, string> = {};
	const decisions: Record<string, FleetBalance> = {};
	for (const routeClass of classes) {
		if (!CLASS_NAME.test(routeClass.name) || routeClass.name in routes)
			throw new TypeError(`invalid or repeated route class ${routeClass.name}`);
		if (!LABEL.test(routeClass.hoboLabel))
			throw new TypeError(`invalid hobo label for ${routeClass.name}`);
		const decision = balanceFleet({
			...shared,
			demand: { ...routeClass.demand, id: `fleet-route:${routeClass.name}` },
		});
		decisions[routeClass.name] = decision;
		routes[routeClass.name] =
			decision.selected?.binding === "label"
				? decision.selected.runsOn
				: routeClass.hoboLabel;
	}
	return { routes, decisions };
}
