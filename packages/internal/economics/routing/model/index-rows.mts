import { strictEqual } from "node:assert/strict";

export function indexRows<Row, Value>(
	rows: readonly Row[],
	id: (row: Row) => string,
	value: (row: Row, position: number) => Value,
): Map<string, Value> {
	const index = new Map<string, Value>();
	for (const [position, row] of rows.entries()) {
		const key = id(row);
		strictEqual(index.has(key), false, `duplicate routing identifier ${key}`);
		index.set(key, value(row, position));
	}
	return index;
}
