import { assertTotalOrder, fc } from "@hobo/core/order-laws";
import { describe, expect, it } from "vitest";
import { SelectionStrategy } from "../../src/_generated/cd_pb.js";
import {
	compareVersions,
	parseSemver,
	parseSemverRange,
	selectNewest,
	versionAllowed,
} from "../../src/sources/selection.js";

describe("semver", () => {
	it("parses SemVer 2.0 with an optional leading v and orders prereleases below releases", () => {
		expect(parseSemver("v1.2.3")).toMatchObject({
			major: 1,
			minor: 2,
			patch: 3,
		});
		expect(parseSemver("1.2")).toBeUndefined();
		expect(parseSemver("01.2.3")).toBeUndefined();
		const order = [
			"1.0.0-alpha",
			"1.0.0-alpha.1",
			"1.0.0-beta.2",
			"1.0.0-beta.11",
			"1.0.0-rc.1",
			"1.0.0",
			"1.0.1",
		];
		const shuffled = [...order].reverse();
		shuffled.sort((a, b) => compareVersions(SelectionStrategy.SEMVER, a, b));
		expect(shuffled).toEqual(order);
	});

	it("evaluates caret, tilde, x, hyphen, comparator and OR ranges", () => {
		const range = (text: string) => {
			const parsed = parseSemverRange(text);
			if (!parsed.ok) throw new Error(text);
			return parsed.value;
		};
		expect(range("^1.2.3").test("1.9.0")).toBe(true);
		expect(range("^1.2.3").test("2.0.0")).toBe(false);
		expect(range("^0.2.3").test("0.3.0")).toBe(false);
		expect(range("~1.2.3").test("1.2.9")).toBe(true);
		expect(range("~1.2.3").test("1.3.0")).toBe(false);
		expect(range("1.x").test("1.4.2")).toBe(true);
		expect(range("1.2.3 - 1.4.0").test("1.4.0")).toBe(true);
		expect(range(">=1.0.0 <2.0.0").test("2.0.0")).toBe(false);
		expect(range("<1.0.0 || >=3.0.0").test("3.1.0")).toBe(true);
		expect(range("*").test("0.0.1")).toBe(true);
		expect(range("^1.2.3").test("1.3.0-rc.1")).toBe(false);
		expect(range(">=1.3.0-rc.0").test("1.3.0-rc.1")).toBe(true);
		expect(range(">=1.2.0-0 <1.2").test("1.2.0-1")).toBe(false);
		expect(range(">=1.2.0-0 <1.2").test("1.2.0-0")).toBe(false);
		expect(range(">=1.2.0-0 <1.3").test("1.2.0-1")).toBe(true);
		expect(parseSemverRange("^^1").ok).toBe(false);
	});
});

const versionText = fc.oneof(
	fc
		.record({
			prefix: fc.constantFrom("", "v"),
			core: fc.tuple(fc.nat(3), fc.nat(3), fc.nat(3)),
			prerelease: fc.constantFrom(
				"",
				"-alpha",
				"-alpha.1",
				"-beta.2",
				"-beta.11",
				"-rc.1",
				"-0",
				"-9007199254740992",
				"-9007199254740993",
			),
			build: fc.constantFrom("", "+b1", "+b2"),
		})
		.map(
			({ prefix, core, prerelease, build }) =>
				`${prefix}${core.join(".")}${prerelease}${build}`,
		),
	fc.constantFrom("latest", "main", "", "1.0", "01.2.3"),
	fc.string({ maxLength: 4 }),
);

describe("version order", () => {
	it("is a total order under the semver strategy", () => {
		assertTotalOrder(
			(left: string, right: string) =>
				compareVersions(SelectionStrategy.SEMVER, left, right),
			versionText,
		);
	});

	it("is a total order under the lexical strategy", () => {
		assertTotalOrder(
			(left: string, right: string) =>
				compareVersions(SelectionStrategy.LEXICAL, left, right),
			versionText,
		);
	});

	it("keeps numeric prerelease identifiers beyond 2^53 distinct", () => {
		const exact = parseSemverRange("=1.0.0-9007199254740993");
		if (!exact.ok) throw new Error("range must parse");
		expect(exact.value.test("1.0.0-9007199254740993")).toBe(true);
		expect(exact.value.test("1.0.0-9007199254740992")).toBe(false);
	});
});

describe("selection", () => {
	it("filters by allow pattern, ignore patterns and semver range", () => {
		const subscription = {
			selection: SelectionStrategy.SEMVER,
			allowPattern: "^v?\\d+\\.\\d+\\.\\d+$",
			ignorePatterns: ["^1\\.2\\.4$"],
			semverRange: "^1.2.0",
		};
		expect(versionAllowed(subscription, "1.2.3").ok).toBe(true);
		expect(versionAllowed(subscription, "1.2.4").ok).toBe(false);
		expect(versionAllowed(subscription, "latest").ok).toBe(false);
		expect(versionAllowed(subscription, "2.0.0").ok).toBe(false);
	});

	it("selects the newest N in ascending order and never returns versions at or below the high-water mark", () => {
		const picked = selectNewest(
			SelectionStrategy.SEMVER,
			["1.0.0", "1.3.0", "1.1.0", "1.2.0", "0.9.0"],
			2,
			"1.0.0",
		);
		expect(picked).toEqual(["1.2.0", "1.3.0"]);
		expect(
			selectNewest(SelectionStrategy.LEXICAL, ["b", "c", "a"], 5, "b"),
		).toEqual(["c"]);
	});
});
