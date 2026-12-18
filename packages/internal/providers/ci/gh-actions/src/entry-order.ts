import { compareCodeUnits, type Ordering } from "@hobo/core/order";

export function compareEntryKeys<Value>(
	[leftKey]: readonly [string, Value],
	[rightKey]: readonly [string, Value],
): Ordering {
	return compareCodeUnits(leftKey, rightKey);
}
