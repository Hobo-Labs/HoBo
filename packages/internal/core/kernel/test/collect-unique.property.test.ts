import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { collectUnique, DuplicateKeyConflict } from "../src/collect-unique.js";

const SEED = 20261218;
const RUNS = 400;

type Entry = Readonly<{ key: number; value: number }>;

const entry = fc.record({
	key: fc.integer({ min: 0, max: 5 }),
	value: fc.integer({ min: 0, max: 2 }),
});

const listsWithDuplicates = fc
	.array(entry, { minLength: 1, maxLength: 12 })
	.chain((entries) =>
		fc
			.array(fc.constantFrom(...entries), { minLength: 1, maxLength: 6 })
			.chain((repeats) =>
				fc.shuffledSubarray([...entries, ...repeats], {
					minLength: entries.length + repeats.length,
				}),
			),
	);

const byKey = (item: Entry): number => item.key;
const sameValue = (first: Entry, second: Entry): boolean =>
	first.value === second.value;

describe("collectUnique", () => {
	it("reports a conflict exactly when two entries with one key differ", () => {
		fc.assert(
			fc.property(listsWithDuplicates, (items) => {
				const result = collectUnique(items, byKey, sameValue);
				const conflicting = items.some((item) =>
					items.some(
						(other) => other.key === item.key && other.value !== item.value,
					),
				);
				expect(result.kind === "conflict").toBe(conflicting);
				if (result.kind !== "conflict") return;
				expect(result.error).toBeInstanceOf(DuplicateKeyConflict);
				expect(result.error.first.key).toBe(result.error.second.key);
				expect(result.error.first.value).not.toBe(result.error.second.value);
			}),
			{ seed: SEED, numRuns: RUNS },
		);
	});

	it("keeps every key once and names each repeated key", () => {
		fc.assert(
			fc.property(listsWithDuplicates, (items) => {
				const result = collectUnique(items, byKey, () => true);
				expect(result.kind).not.toBe("conflict");
				if (result.kind === "conflict") return;
				const keys = items.map(byKey);
				expect([...result.entries.keys()]).toEqual([...new Set(keys)]);
				const repeated = [
					...new Set(keys.filter((key, index) => keys.indexOf(key) !== index)),
				];
				if (result.kind === "ok") expect(repeated).toEqual([]);
				else expect([...result.duplicateKeys].sort()).toEqual(repeated.sort());
				for (const [key, kept] of result.entries)
					expect(kept).toBe(items.find((item) => item.key === key));
			}),
			{ seed: SEED, numRuns: RUNS },
		);
	});

	it("returns ok for distinct keys", () => {
		const result = collectUnique(
			[1, 2, 3],
			(item) => item,
			() => false,
		);
		expect(result.kind).toBe("ok");
	});
});
