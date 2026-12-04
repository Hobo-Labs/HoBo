/**
 * Camp authoring, and the two things a Camp is forbidden to do.
 *
 * `camp.test.ts` covers the shape; this covers the refusals and the
 * canonicalization, which are where the topology model is actually enforced.
 *
 * **A Camp does not own a Bindle and does not choose a provider.** Both are
 * refused with their own error code and a remediation naming the correct call,
 * because the failure they prevent is architectural: a Camp that pinned a
 * provider would make the Bindle→Camp→Yard layering a suggestion rather than a
 * rule, and the whole portability story rests on it being a rule.
 *
 * The environment type is stated, and the optional tier is independent of the name.
 *
 * Canonicalization — sorted, de-duplicated lists and sorted labels — is what
 * lets two Camps written in different orders hash the same, so it is asserted
 * rather than assumed.
 */
/* oxlint-disable anti-slop/no-shape-in-symbol-names, anti-slop/no-unknown-returns, anti-slop/require-safety-comment-for-type-assertion -- SAFETY: test helpers intentionally inspect controlled Camp compatibility fixtures. */
import { describe, expect, it } from "vitest";

import {
	attachCampToYard,
	CAMP_BINDLE_OWNERSHIP_FORBIDDEN,
	CAMP_PROVIDER_SELECTION_FORBIDDEN,
	camp,
	campToContract,
	withResolvers,
} from "../src/camp.js";

const codeOf = (fn: () => unknown): string | undefined => {
	try {
		fn();
		return undefined;
	} catch (error) {
		return (error as { code?: string }).code;
	}
};

describe("camp()", () => {
	it("builds a minimal Camp", () => {
		expect(camp("prod", { envType: "production" })).toMatchObject({
			kind: "camp",
			id: "prod",
			env: "prod",
		});
	});

	it.each(["", null, undefined, 7])("rejects the name %s", (name) => {
		expect(() => camp(name as string, { envType: "development" })).toThrow(
			TypeError,
		);
	});

	it.each([null, "config", 7, []])("rejects the config %s", (config) => {
		expect(() => camp("prod", config as never)).toThrow(TypeError);
	});

	it("takes the last segment of a slash-qualified name as the env", () => {
		expect(camp("acme/prod", { envType: "production" }).env).toBe("prod");
	});

	it("freezes the result", () => {
		expect(Object.isFrozen(camp("prod", { envType: "production" }))).toBe(true);
	});
});

describe("a Camp may not own a Bindle", () => {
	it("refuses a bindle in the config", () => {
		expect(
			codeOf(() =>
				camp("prod", { envType: "production", bindle: {} } as never),
			),
		).toBe(CAMP_BINDLE_OWNERSHIP_FORBIDDEN);
	});

	it("names the correct call in the remediation", () => {
		// An architectural refusal without the alternative is a dead end.
		try {
			camp("prod", { envType: "production", bindle: {} } as never);
		} catch (error) {
			expect((error as { remediation?: string }).remediation).toMatch(
				/deploy\(bindle/u,
			);
		}
	});
});

describe("a Camp may not select a provider", () => {
	it.each([
		"defaultProvider",
		"tiers",
		"bindings",
	])("refuses %s in the config", (key) => {
		// The layering the whole portability story rests on: a Camp that
		// pinned a provider would make Bindle→Camp→Yard a suggestion.
		expect(
			codeOf(() => camp("prod", { envType: "production", [key]: {} } as never)),
		).toBe(CAMP_PROVIDER_SELECTION_FORBIDDEN);
	});

	it("points at yard() in the remediation", () => {
		try {
			camp("prod", { envType: "production", defaultProvider: {} } as never);
		} catch (error) {
			expect((error as { remediation?: string }).remediation).toMatch(
				/yard\(/u,
			);
		}
	});

	it("refuses a provider-shaped label", () => {
		// The same rule, one level down: a label is not an escape hatch.
		expect(
			codeOf(() =>
				camp("prod", {
					envType: "production",
					labels: { provider: "aws" },
				} as never),
			),
		).toBe(CAMP_PROVIDER_SELECTION_FORBIDDEN);
	});

	it.each([
		"provider",
		"providerId",
		"resolverId",
		"PROVIDER",
		"ProviderId",
	])("refuses the label %s in any case", (key) => {
		expect(
			codeOf(() =>
				camp("prod", {
					envType: "production",
					labels: { [key]: "aws" },
				} as never),
			),
		).toBe(CAMP_PROVIDER_SELECTION_FORBIDDEN);
	});

	it("allows an unrelated label", () => {
		expect(
			camp("prod", { envType: "production", labels: { team: "core" } }).labels,
		).toEqual({
			team: "core",
		});
	});

	it("rejects a non-string label value", () => {
		expect(() =>
			camp("prod", { envType: "production", labels: { team: 7 } } as never),
		).toThrow(TypeError);
	});
});

describe("tier is never inferred", () => {
	it.each([
		"edge",
		"app",
		"data",
		"untrusted",
		"ops",
	])("accepts the named tier %s", (tier) => {
		expect(camp("prod", { envType: "production", tier } as never).tier).toBe(
			tier,
		);
	});

	it("refuses an unnamed tier rather than guessing", () => {
		expect(
			codeOf(() =>
				camp("prod", { envType: "production", tier: "backend" } as never),
			),
		).toBe("CAMP_TIER_UNKNOWN");
	});

	it("does not infer a tier from the Camp's name", () => {
		expect(
			camp("data-migration", { envType: "data-migration" }),
		).not.toHaveProperty("tier");
	});

	it("omits tier entirely when unset", () => {
		expect(camp("prod", { envType: "production" })).not.toHaveProperty("tier");
	});

	it("names the permitted tiers in the remediation", () => {
		try {
			camp("prod", { envType: "production", tier: "backend" } as never);
		} catch (error) {
			expect((error as { remediation?: string }).remediation).toMatch(
				/edge, app, data, untrusted, ops/u,
			);
		}
	});
});

describe("canonicalization", () => {
	it("sorts and de-duplicates the require list", () => {
		// Two Camps written in different orders must hash the same.
		expect(
			camp("prod", { envType: "production", require: ["b", "a", "b"] }).require,
		).toEqual(["a", "b"]);
	});

	it("drops empty and non-string entries", () => {
		expect(
			camp("prod", {
				envType: "production",
				require: ["a", "", 7, null],
			} as never).require,
		).toEqual(["a"]);
	});

	it("applies the same rules to prefer", () => {
		expect(
			camp("prod", { envType: "production", prefer: ["z", "a", "a"] }).prefer,
		).toEqual(["a", "z"]);
	});

	it("treats a non-array list as empty", () => {
		expect(
			camp("prod", { envType: "production", require: "a" } as never).require,
		).toEqual([]);
	});

	it("sorts label keys", () => {
		expect(
			Object.keys(
				camp("prod", { envType: "production", labels: { z: "1", a: "2" } })
					.labels,
			),
		).toEqual(["a", "z"]);
	});

	it("freezes the canonicalized lists", () => {
		const built = camp("prod", { envType: "production", require: ["a"] });
		expect(Object.isFrozen(built.require)).toBe(true);
	});

	it("keeps a provider name as the Camp id", () => {
		expect(camp("aws", { envType: "aws" }).id).toBe("aws");
	});

	it("leaves an unrelated suffix alone", () => {
		expect(camp("prod-eu", { envType: "prod-eu" }).id).toBe("prod-eu");
	});
});

describe("attachCampToYard", () => {
	it("qualifies the id with the yard", () => {
		const attached = attachCampToYard(camp("prod", { envType: "production" }), {
			yardId: "y1",
			providerId: "aws",
		});
		expect(attached.id).toBe("y1/prod");
		expect(attached.name).toBe("y1/prod");
	});

	it("derives the provider from the yard", () => {
		// Derived, never chosen — which is the whole point of attachment.
		expect(
			attachCampToYard(camp("prod", { envType: "production" }), {
				yardId: "y1",
				providerId: "aws",
			}).derivedProviderId,
		).toBe("aws");
	});

	it("records the enclosing yard", () => {
		expect(
			attachCampToYard(camp("prod", { envType: "production" }), {
				yardId: "y1",
				providerId: "aws",
			}).enclosingYardId,
		).toBe("y1");
	});

	it("rejects a non-Camp", () => {
		expect(() =>
			attachCampToYard({ kind: "yard" } as never, {
				yardId: "y1",
				providerId: "aws",
			}),
		).toThrow(TypeError);
	});

	it.each(["", null, undefined])("rejects the yard id %s", (yardId) => {
		expect(() =>
			attachCampToYard(camp("prod", { envType: "production" }), {
				yardId: yardId as string,
				providerId: "aws",
			}),
		).toThrow(TypeError);
	});

	it("rejects an empty provider id", () => {
		expect(() =>
			attachCampToYard(camp("prod", { envType: "production" }), {
				yardId: "y1",
				providerId: "",
			}),
		).toThrow(TypeError);
	});

	it("refuses to re-attach to a different provider", () => {
		// Silently re-deriving would let one Camp object mean two providers.
		const attached = attachCampToYard(camp("prod", { envType: "production" }), {
			yardId: "y1",
			providerId: "aws",
		});
		expect(
			codeOf(() =>
				attachCampToYard(attached, { yardId: "y2", providerId: "gcp" }),
			),
		).toBe(CAMP_PROVIDER_SELECTION_FORBIDDEN);
	});

	it("permits re-attaching to the same provider", () => {
		const attached = attachCampToYard(camp("prod", { envType: "production" }), {
			yardId: "y1",
			providerId: "aws",
		});
		expect(() =>
			attachCampToYard(attached, { yardId: "y2", providerId: "aws" }),
		).not.toThrow();
	});

	it("freezes the attached Camp", () => {
		expect(
			Object.isFrozen(
				attachCampToYard(camp("prod", { envType: "production" }), {
					yardId: "y1",
					providerId: "aws",
				}),
			),
		).toBe(true);
	});
});

describe("campToContract", () => {
	it("keeps the local id for an unattached Camp", () => {
		expect(campToContract(camp("prod", { envType: "production" })).id).toBe(
			"prod",
		);
	});

	it("strips the yard prefix from an attached Camp", () => {
		// A shape is Yard-relative, so carrying the Yard id would double it.
		const attached = attachCampToYard(camp("prod", { envType: "production" }), {
			yardId: "y1",
			providerId: "aws",
		});
		expect(campToContract(attached).id).toBe("prod");
	});

	it("carries env, envType and the canonical lists", () => {
		const shape = campToContract(
			camp("prod", { envType: "production", require: ["a"] }),
		);
		expect(shape).toMatchObject({
			env: "prod",
			envType: "production",
			require: ["a"],
		});
	});

	it("does not leak the derived provider into the shape", () => {
		// A shape is the provider-neutral projection; including the derivation
		// would put provider detail back where it was refused.
		const attached = attachCampToYard(camp("prod", { envType: "production" }), {
			yardId: "y1",
			providerId: "aws",
		});
		expect(campToContract(attached)).not.toHaveProperty("derivedProviderId");
	});

	it("freezes the shape", () => {
		expect(
			Object.isFrozen(campToContract(camp("prod", { envType: "production" }))),
		).toBe(true);
	});
});

describe("withResolvers", () => {
	it("rejects a non-Camp", () => {
		expect(() => withResolvers({ kind: "yard" } as never, {})).toThrow(
			TypeError,
		);
	});

	it("returns a Camp", () => {
		expect(
			withResolvers(camp("prod", { envType: "production" }), {}).kind,
		).toBe("camp");
	});

	it("freezes the result", () => {
		expect(
			Object.isFrozen(
				withResolvers(camp("prod", { envType: "production" }), {}),
			),
		).toBe(true);
	});
});
