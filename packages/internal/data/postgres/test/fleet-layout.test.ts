import { describe, expect, it } from "vitest";
import { insertionOrder } from "../src/fleet/replication.js";
import { parseCount, parseFlag } from "../src/fleet/sql.js";
import {
	isReplicatedTable,
	parseFleetLayout,
	quoteIdentifier,
} from "../src/index.js";

describe("fleet layout", () => {
	it("the empty prefix copies a whole schema except control and excluded tables", () => {
		const layout = parseFleetLayout({
			dataPrefix: "",
			controlPrefix: "hobo_fleet_",
			excludedTables: ["schema_migrations"],
		});
		expect(isReplicatedTable(layout, "events")).toBe(true);
		expect(isReplicatedTable(layout, "streams")).toBe(true);
		expect(isReplicatedTable(layout, "hobo_fleet_assignments")).toBe(false);
		expect(isReplicatedTable(layout, "schema_migrations")).toBe(false);
	});

	it.each([
		["Quoted", "x_", "controlPrefix", /lower-case/u],
		["f".repeat(41), "x_", "controlPrefix", /no room/u],
		["app_", "app_data_", "controlPrefix", /cover the data tables/u],
	])(
		"refuses control prefix %s over data prefix %s",
		(controlPrefix, dataPrefix, field, message) => {
			expect(() => parseFleetLayout({ controlPrefix, dataPrefix })).toThrow(
				expect.objectContaining({
					code: "FLEET_CONFIGURATION_INVALID",
					detail: { field },
					message: expect.stringMatching(message),
				}),
			);
		},
	);
});

describe("catalog text", () => {
	it("quotes any identifier PostgreSQL can hold and refuses the rest", () => {
		expect(quoteIdentifier('a"b')).toBe('"a""b"');
		for (const unusable of ["", "a\u0000b"])
			expect(() => quoteIdentifier(unusable)).toThrow(/unusable identifier/u);
	});

	it("reads counts and flags exactly or not at all", () => {
		expect(parseCount("9007199254740991", "rows")).toBe(
			Number.MAX_SAFE_INTEGER,
		);
		for (const inexact of ["9007199254740993", "-1", "1.5", "1e3", ""])
			expect(() => parseCount(inexact, "rows")).toThrow(/safe integer/u);
		expect(["true", "t", "false", "f"].map((v) => parseFlag(v, "on"))).toEqual([
			true,
			true,
			false,
			false,
		]);
		expect(() => parseFlag("yes", "on")).toThrow(/not a boolean/u);
	});
});

describe("insertionOrder", () => {
	it("puts every referenced table before the tables pointing at it", () => {
		const order = insertionOrder([
			{ name: "events", references: ["streams"] },
			{ name: "outbox", references: ["events"] },
			{ name: "streams", references: [] },
			{ name: "alpha", references: [] },
		]).map((table) => table.name);
		expect(order).toEqual(["alpha", "streams", "events", "outbox"]);
	});

	it("orders a cycle deterministically rather than looping", () => {
		expect(
			insertionOrder([
				{ name: "b", references: ["a"] },
				{ name: "a", references: ["b"] },
			]).map((table) => table.name),
		).toEqual(["b", "a"]);
	});

	it("refuses a catalog that lists one table twice instead of dropping a copy", () => {
		expect(() =>
			insertionOrder([
				{ name: "events", references: [] },
				{ name: "events", references: ["streams"] },
			]),
		).toThrow(
			expect.objectContaining({
				code: "FLEET_RECORD_INVALID",
				detail: { table: "events" },
			}),
		);
	});
});
