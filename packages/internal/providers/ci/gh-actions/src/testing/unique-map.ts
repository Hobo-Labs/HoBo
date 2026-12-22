import { collectUnique } from "@hobo/core/collect-unique";

export function uniqueMap<Key, Value>(
	entries: Iterable<readonly [Key, Value]>,
): ReadonlyMap<Key, Value> {
	const collected = collectUnique(
		entries,
		([key]) => key,
		([, first], [, second]) => Object.is(first, second),
	);
	if (collected.kind === "conflict") throw collected.error;
	const unique = new Map<Key, Value>();
	for (const [key, [, value]] of collected.entries) unique.set(key, value);
	return unique;
}
