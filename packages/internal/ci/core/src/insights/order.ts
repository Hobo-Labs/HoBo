import { compareCodeUnits, type Ordering } from "@hobo/core/order";

export function compareTextIgnoringCase(left: string, right: string): Ordering {
	return (
		compareCodeUnits(left.toLowerCase(), right.toLowerCase()) ||
		compareCodeUnits(left, right)
	);
}
