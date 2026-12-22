import { compareSemver, semver } from "@hobo/core/order";
import { assertTotalOrder, fc } from "@hobo/core/order-laws";
import { describe, expect, it } from "vitest";

import {
	latestSatisfying,
	type PackUpgradeInput,
	planPackUpgrade,
	type UpgradeCandidate,
} from "../src/lifecycle.js";
import { parsePackVersion } from "../src/manifest.js";

const v = parsePackVersion;

function candidate(
	version: string,
	overrides: Partial<UpgradeCandidate> = {},
): UpgradeCandidate {
	return {
		packVersion: v(version),
		profileIds: ["data.postgres/v1"],
		verified: true,
		...overrides,
	};
}

function inputs(overrides: Partial<PackUpgradeInput> = {}): PackUpgradeInput {
	return {
		packId: "pack.postgres.oci/v1",
		installed: candidate("1.2.0"),
		available: [candidate("1.2.0")],
		...overrides,
	};
}

describe("pack versions order by SemVer precedence", () => {
	it("is a total order on pack versions", () => {
		const part = fc.constantFrom(0, 1, 2, 9, 10);
		const packVersion = fc
			.tuple(part, part, part)
			.map((numbers) => v(numbers.join(".")));
		assertTotalOrder(
			(left, right) => compareSemver(semver(left), semver(right)),
			packVersion,
		);
	});

	it("sorts numerically, not lexically", () => {
		const versions = ["2.0.0", "1.10.3", "1.2.0", "1.9.9"].map(v);
		expect(
			[...versions].sort((left, right) =>
				compareSemver(semver(left), semver(right)),
			),
		).toEqual(["1.2.0", "1.9.9", "1.10.3", "2.0.0"].map(v));
	});

	it("tells apart parts beyond the safe integer range", () => {
		const found = latestSatisfying(
			["1.9007199254740992.0", "1.9007199254740993.0"].map(v),
			1,
		);
		expect(found).toBe(v("1.9007199254740993.0"));
	});
});

describe("major identifiers beyond the safe integer range", () => {
	const even = "9007199254740992.0.0";
	const odd = "9007199254740993.0.0";
	const accepted = 2 ** 53;

	it("holds across distinct majors that round to the same number", () => {
		const verdict = planPackUpgrade(
			inputs({ installed: candidate(even), available: [candidate(odd)] }),
		);
		expect(verdict.action).toBe("hold");
		expect(verdict.target).toBeUndefined();
		expect(verdict.reasons).toEqual(["major-boundary"]);
		expect(verdict.availableMajors).toEqual([]);
	});

	it("does not accept a neighboring major in place of the requested one", () => {
		const verdict = planPackUpgrade(
			inputs({ available: [candidate(odd)], acceptMajor: accepted }),
		);
		expect(verdict.action).toBe("hold");
		expect(verdict.target).toBeUndefined();
		expect(verdict.reasons).toEqual(["major-boundary"]);
		expect(latestSatisfying([v(odd)], accepted)).toBeUndefined();
	});

	it("lists and accepts only exactly representable majors", () => {
		const versions = [
			odd,
			"9007199254740994.0.0",
			even,
			"9007199254740992.1.0",
		];
		const verdict = planPackUpgrade(
			inputs({
				available: versions.map((version) => candidate(version)),
				acceptMajor: accepted,
			}),
		);
		expect(verdict.availableMajors).toEqual([accepted, accepted + 2]);
		expect(verdict.reasons).toEqual(["major-accepted"]);
		expect(verdict.target?.packVersion).toBe("9007199254740992.1.0");
		expect(latestSatisfying(versions.map(v), accepted)).toBe(
			"9007199254740992.1.0",
		);
	});

	it("can upgrade within an installed major that has no numeric representation", () => {
		const verdict = planPackUpgrade(
			inputs({
				installed: candidate(odd),
				available: [
					candidate("9007199254740993.1.0"),
					candidate("9007199254740994.0.0"),
				],
			}),
		);
		expect(verdict.target?.packVersion).toBe("9007199254740993.1.0");
		expect(verdict.reasons).toEqual(["major-boundary", "newer-in-major"]);
	});

	it("matches a numeric major by its exact value even if its shortest decimal string differs", () => {
		const value = 2 ** 60;
		const exact = v("1152921504606846976.0.0");
		const rounded = v("1152921504606847000.0.0");
		expect(latestSatisfying([exact, rounded], value)).toBe(exact);
	});

	it("reports a boundary without returning infinity for a very long major", () => {
		const version = `${"9".repeat(310)}.0.0`;
		const verdict = planPackUpgrade(
			inputs({ available: [candidate(version)] }),
		);
		expect(verdict.action).toBe("hold");
		expect(verdict.reasons).toEqual(["major-boundary"]);
		expect(verdict.availableMajors).toEqual([]);
	});

	it("ignores fractional and non-finite requests", () => {
		for (const major of [1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
			expect(latestSatisfying([v(even)], major)).toBeUndefined();
			expect(
				planPackUpgrade(
					inputs({ available: [candidate(even)], acceptMajor: major }),
				).action,
			).toBe("hold");
		}
	});
});

describe("latestSatisfying", () => {
	it("picks the highest version inside the same major", () => {
		const found = latestSatisfying(
			["1.0.0", "1.4.0", "1.10.2", "2.0.0"].map(v),
			1,
		);
		expect(found).toBe("1.10.2");
	});

	it("returns undefined when no version is in that major", () => {
		expect(latestSatisfying(["2.0.0", "3.1.0"].map(v), 1)).toBeUndefined();
	});

	it("returns undefined for an empty list", () => {
		expect(latestSatisfying([], 1)).toBeUndefined();
	});
});

describe("nothing newer", () => {
	it("holds when the installed version is the only one available", () => {
		const verdict = planPackUpgrade(inputs());
		expect(verdict.action).toBe("hold");
		expect(verdict.target).toBeUndefined();
		expect(verdict.reasons).toEqual([]);
	});

	it("holds when every available version is older", () => {
		const verdict = planPackUpgrade(
			inputs({
				installed: candidate("1.5.0"),
				available: [candidate("1.4.0"), candidate("1.2.0")],
			}),
		);
		expect(verdict.action).toBe("hold");
		expect(verdict.target).toBeUndefined();
	});
});

describe("an in-major upgrade", () => {
	it("takes the highest compatible version", () => {
		const verdict = planPackUpgrade(
			inputs({
				available: [candidate("1.2.0"), candidate("1.3.0"), candidate("1.9.1")],
			}),
		);
		expect(verdict.action).toBe("upgrade");
		expect(verdict.target?.packVersion).toBe("1.9.1");
		expect(verdict.reasons).toContain("newer-in-major");
	});

	it("does not reach across a major boundary on its own", () => {
		const verdict = planPackUpgrade(
			inputs({ available: [candidate("1.3.0"), candidate("2.0.0")] }),
		);
		expect(verdict.action).toBe("upgrade");
		expect(verdict.target?.packVersion).toBe("1.3.0");
	});
});

describe("crossing a major", () => {
	it("holds and names the boundary when a new major exists", () => {
		const verdict = planPackUpgrade(
			inputs({ available: [candidate("1.2.0"), candidate("2.1.0")] }),
		);
		expect(verdict.action).toBe("hold");
		expect(verdict.reasons).toContain("major-boundary");
		expect(verdict.availableMajors).toEqual([2]);
	});

	it("crosses when the major is asked for by name", () => {
		const verdict = planPackUpgrade(
			inputs({
				available: [candidate("1.2.0"), candidate("2.1.0")],
				acceptMajor: 2,
			}),
		);
		expect(verdict.action).toBe("upgrade");
		expect(verdict.target?.packVersion).toBe("2.1.0");
		expect(verdict.reasons).toContain("major-accepted");
	});

	it("does not skip an intermediate major that was not accepted", () => {
		const verdict = planPackUpgrade(
			inputs({
				available: [candidate("2.0.0"), candidate("3.0.0")],
				acceptMajor: 2,
			}),
		);
		expect(verdict.target?.packVersion).toBe("2.0.0");
	});

	it("reports every available major above the installed one", () => {
		const verdict = planPackUpgrade(
			inputs({
				available: [candidate("2.0.0"), candidate("3.1.0"), candidate("3.0.0")],
			}),
		);
		expect(verdict.availableMajors).toEqual([2, 3]);
	});

	it("ignores an accepted major that is older than what is installed", () => {
		const verdict = planPackUpgrade(
			inputs({
				installed: candidate("2.1.0"),
				available: [candidate("1.9.0"), candidate("2.1.0")],
				acceptMajor: 1,
			}),
		);
		expect(verdict.action).toBe("hold");
		expect(verdict.target).toBeUndefined();
	});
});

describe("verification", () => {
	it("blocks rather than silently choosing an older verified version", () => {
		const verdict = planPackUpgrade(
			inputs({
				available: [
					candidate("1.2.0"),
					candidate("1.5.0", { verified: false }),
				],
			}),
		);
		expect(verdict.action).toBe("blocked");
		expect(verdict.reasons).toContain("unverified-target");
		expect(verdict.target?.packVersion).toBe("1.5.0");
	});

	it("blocks on an unverified major even when the major was accepted", () => {
		const verdict = planPackUpgrade(
			inputs({
				available: [candidate("2.0.0", { verified: false })],
				acceptMajor: 2,
			}),
		);
		expect(verdict.action).toBe("blocked");
		expect(verdict.reasons).toContain("unverified-target");
	});

	it("does not block on an unverified version nobody would pick", () => {
		const verdict = planPackUpgrade(
			inputs({
				available: [
					candidate("1.1.0", { verified: false }),
					candidate("1.2.0"),
				],
			}),
		);
		expect(verdict.action).toBe("hold");
		expect(verdict.reasons).toEqual([]);
	});
});

describe("profile claims", () => {
	it("blocks an upgrade that drops a profile the installed pack implements", () => {
		const verdict = planPackUpgrade(
			inputs({
				installed: candidate("1.2.0", {
					profileIds: ["data.postgres/v1", "data.backup/v1"],
				}),
				available: [candidate("1.5.0", { profileIds: ["data.postgres/v1"] })],
			}),
		);
		expect(verdict.action).toBe("blocked");
		expect(verdict.reasons).toContain("profile-dropped");
		expect(verdict.droppedProfiles).toEqual(["data.backup/v1"]);
	});

	it("permits an upgrade that adds a profile", () => {
		const verdict = planPackUpgrade(
			inputs({
				available: [
					candidate("1.5.0", {
						profileIds: ["data.postgres/v1", "data.backup/v1"],
					}),
				],
			}),
		);
		expect(verdict.action).toBe("upgrade");
		expect(verdict.droppedProfiles).toEqual([]);
	});

	it("still blocks a dropped profile across an accepted major", () => {
		const verdict = planPackUpgrade(
			inputs({
				installed: candidate("1.2.0", {
					profileIds: ["data.postgres/v1", "data.backup/v1"],
				}),
				available: [candidate("2.0.0", { profileIds: ["data.postgres/v1"] })],
				acceptMajor: 2,
			}),
		);
		expect(verdict.action).toBe("blocked");
		expect(verdict.reasons).toContain("profile-dropped");
	});

	it("reports dropped profiles sorted, so the verdict is stable", () => {
		const verdict = planPackUpgrade(
			inputs({
				installed: candidate("1.2.0", {
					profileIds: ["z.one/v1", "a.two/v1", "data.postgres/v1"],
				}),
				available: [candidate("1.5.0", { profileIds: ["data.postgres/v1"] })],
			}),
		);
		expect(verdict.droppedProfiles).toEqual(["a.two/v1", "z.one/v1"]);
	});
});

describe("verdict shape", () => {
	it("names every reason it acted on", () => {
		const verdict = planPackUpgrade(
			inputs({
				installed: candidate("1.2.0", {
					profileIds: ["data.postgres/v1", "data.backup/v1"],
				}),
				available: [
					candidate("2.0.0", {
						profileIds: ["data.postgres/v1"],
						verified: false,
					}),
				],
				acceptMajor: 2,
			}),
		);
		expect([...verdict.reasons].sort()).toEqual([
			"major-accepted",
			"profile-dropped",
			"unverified-target",
		]);
	});

	it("carries the pack id and the installed version forward", () => {
		const verdict = planPackUpgrade(inputs());
		expect(verdict.packId).toBe("pack.postgres.oci/v1");
		expect(verdict.installed.packVersion).toBe("1.2.0");
	});

	it("is a pure function of its input", () => {
		const input = inputs({
			available: [candidate("1.4.0"), candidate("2.0.0")],
		});
		expect(planPackUpgrade(input)).toEqual(planPackUpgrade(input));
	});

	it("does not mutate the input, including the available list order", () => {
		const input = inputs({
			available: [candidate("1.9.0"), candidate("1.3.0")],
		});
		const before = structuredClone(input);
		planPackUpgrade(input);
		expect(input).toEqual(before);
	});

	it("holds with no target when nothing is available at all", () => {
		const verdict = planPackUpgrade(inputs({ available: [] }));
		expect(verdict.action).toBe("hold");
		expect(verdict.target).toBeUndefined();
		expect(verdict.availableMajors).toEqual([]);
	});
});
