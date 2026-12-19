export class DuplicateKeyConflict<Key, Item> extends Error {
	readonly key: Key;
	readonly first: Item;
	readonly second: Item;

	constructor(key: Key, first: Item, second: Item) {
		super(`Two different entries share the key ${String(key)}.`);
		this.name = "DuplicateKeyConflict";
		this.key = key;
		this.first = first;
		this.second = second;
	}
}

export type UniqueCollection<Key, Item> =
	| Readonly<{ kind: "ok"; entries: ReadonlyMap<Key, Item> }>
	| Readonly<{
			kind: "identical-duplicate";
			entries: ReadonlyMap<Key, Item>;
			duplicateKeys: readonly Key[];
	  }>
	| Readonly<{ kind: "conflict"; error: DuplicateKeyConflict<Key, Item> }>;

export function collectUnique<Item, Key>(
	items: Iterable<Item>,
	key: (item: Item) => Key,
	equivalent: (first: Item, second: Item) => boolean,
): UniqueCollection<Key, Item> {
	const firstByKey = new Map<Key, readonly [Item]>();
	const duplicateKeys = new Set<Key>();
	for (const item of items) {
		const itemKey = key(item);
		const recorded = firstByKey.get(itemKey);
		if (recorded === undefined) {
			firstByKey.set(itemKey, [item]);
			continue;
		}
		const [first] = recorded;
		if (!equivalent(first, item))
			return {
				kind: "conflict",
				error: new DuplicateKeyConflict(itemKey, first, item),
			};
		duplicateKeys.add(itemKey);
	}
	const entries = new Map<Key, Item>();
	for (const [itemKey, [item]] of firstByKey) entries.set(itemKey, item);
	return duplicateKeys.size === 0
		? { kind: "ok", entries }
		: {
				kind: "identical-duplicate",
				entries,
				duplicateKeys: [...duplicateKeys],
			};
}
