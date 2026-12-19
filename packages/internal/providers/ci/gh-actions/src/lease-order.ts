import type { Lease } from "@hobo/ci-core";
import {
	compareCodeUnits,
	compareInstants,
	type Ordering,
	parseInstant,
} from "@hobo/core/order";

export type LeaseCreation = Pick<Lease, "createdAt" | "id">;

export function compareLeaseCreation(
	left: LeaseCreation,
	right: LeaseCreation,
): Ordering {
	return (
		compareInstants(
			parseInstant(left.createdAt),
			parseInstant(right.createdAt),
		) || compareCodeUnits(left.id, right.id)
	);
}

export function compareLeasesNewestFirst(
	left: LeaseCreation,
	right: LeaseCreation,
): Ordering {
	return (
		compareInstants(
			parseInstant(right.createdAt),
			parseInstant(left.createdAt),
		) || compareCodeUnits(left.id, right.id)
	);
}
