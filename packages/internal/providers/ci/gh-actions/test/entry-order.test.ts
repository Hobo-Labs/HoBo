import { assertTotalOrder, fc } from "@hobo/core/order-laws";
import { describe, expect, it } from "vitest";
import { compareEntryKeys } from "../src/entry-order.js";

const entry = fc.tuple(
	fc.constantFrom("a", "a+b", "a,b", "b", "B", ""),
	fc.constantFrom("read", "write"),
);

describe("compareEntryKeys", () => {
	it("is a total order on the entry key", () => {
		assertTotalOrder(compareEntryKeys, entry, {
			equals: ([leftKey], [rightKey]) => leftKey === rightKey,
		});
	});

	it("orders by key even when a key extends another with a low code unit", () => {
		const entries: [string, string][] = [
			["a+b", "write"],
			["a", "write"],
		];
		expect(entries.sort(compareEntryKeys)).toEqual([
			["a", "write"],
			["a+b", "write"],
		]);
	});
});
