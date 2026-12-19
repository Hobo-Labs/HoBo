import { describe, expect, it } from "vitest";
import { parseFixtureDocument } from "../src/parse.js";

describe("parseFixtureDocument", () => {
	it("keeps every current assignment as data, __proto__ included", () => {
		const fixture = parseFixtureDocument(
			JSON.parse('{"current":{"__proto__":"hosted","ci":"box","n":1}}'),
		);
		expect(Object.getPrototypeOf(fixture.current)).toBe(Object.prototype);
		expect(Object.entries(fixture.current ?? {})).toEqual([
			["__proto__", "hosted"],
			["ci", "box"],
		]);
	});
});
