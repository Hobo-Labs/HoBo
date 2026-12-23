import type {
	BackendId,
	BackendRef,
	RoutingArea,
	RoutingRule,
	RoutingWeightStrategy,
} from "../src/ports/traffic-routing.js";

export function exhaustSteeringRules(
	backends: readonly BackendRef[],
	area: RoutingArea,
	id: BackendId,
): readonly RoutingRule[] {
	const geographies = [{ areas: [area], backendIds: [id] }] as const;
	// @ts-expect-error
	const areasMissing: RoutingRule = { backends, weightStrategy: "geography" };
	// @ts-expect-error
	const areasIgnored: RoutingRule = {
		backends,
		weightStrategy: "latency",
		geographies,
	};
	// @ts-expect-error
	const unparsedArea: RoutingArea = "WEU";
	return [
		{ backends, weightStrategy: "geography", geographies },
		{ backends, weightStrategy: "latency" },
		areasMissing,
		areasIgnored,
		{
			backends,
			weightStrategy: "geography",
			geographies: [{ areas: [unparsedArea], backendIds: [id] }],
		},
	];
}

// @ts-expect-error
export const ambiguousStrategy: RoutingWeightStrategy = "locality";
