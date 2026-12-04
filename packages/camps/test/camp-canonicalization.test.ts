/**
 * Camp authoring: canonicalization, the provider-neutrality guards, and Yard
 * attachment.
 *
 * A Camp exists to be placeable on any provider. Every guard here stops the
 * same class of failure: a Camp that names a provider, an account, or a region
 * still builds and still deploys — on exactly one provider — and nobody finds
 * out until a migration. The canonicalization assertions guard the other
 * silent failure: two authors writing the same Camp producing two different
 * identities, and therefore two different placement receipts.
 */

import { CAMP_TIERS } from "@hobo/core";
/* oxlint-disable anti-slop/no-shape-in-symbol-names, anti-slop/no-unknown-parameters, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type -- SAFETY: test helpers intentionally inspect controlled canonicalization fixtures. */
import { describe, expect, it } from "vitest";

import {
	attachCampToYard,
	CAMP_BINDLE_OWNERSHIP_FORBIDDEN,
	CAMP_PROVIDER_SELECTION_FORBIDDEN,
	camp,
	campToContract,
	withResolvers,
} from "../src/camp.js";
import { TOPOLOGY_CONTRACT_VERSION } from "../src/types.js";

function codeOf(error: unknown): string | undefined {
	return (error as { code?: string }).code;
}

/** Assert the refusal carries the migration code callers branch on. */
function expectMigrationRefusal(run: () => unknown, match: RegExp): void {
	try {
		run();
	} catch (error) {
		expect((error as Error).message).toMatch(match);
		// The code is what a codemod and the CLI's remediation hint key on. A
		// bare TypeError would satisfy `toThrow()` and tell an author nothing
		// about how to migrate.
		expect(codeOf(error)).toBe(CAMP_PROVIDER_SELECTION_FORBIDDEN);
		return;
	}
	expect.unreachable(`expected a refusal matching ${match}`);
}

describe("camp() — identity and naming", () => {
	it("builds a frozen Camp stamped with the topology contract version", () => {
		const result = camp("prod", { envType: "production" });
		expect(result.kind).toBe("camp");
		// The contract version is how a reader of a stored topology knows which
		// shape it is looking at; omitting it would make an old topology
		// indistinguishable from a current one.
		expect(result.contract).toBe(TOPOLOGY_CONTRACT_VERSION);
		expect(Object.isFrozen(result)).toBe(true);
		expect(Object.isFrozen(result.require)).toBe(true);
		expect(Object.isFrozen(result.labels)).toBe(true);
	});

	it("takes the last path segment of a slashed name as the env", () => {
		// A Camp authored as `acme/prod` is the `prod` Camp; keeping the whole
		// string would give the Camp an empty local name.
		const result = camp("acme/prod", { envType: "production" });
		expect(result.env).toBe("prod");
		expect(result.id).toBe("prod");
		expect(result.name).toBe("prod");
	});

	it("keeps id and name identical", () => {
		// They are the same string by construction. A consumer that displays one
		// and keys on the other must not be able to see them diverge.
		const result = camp("staging", { envType: "staging" });
		expect(result.id).toBe(result.name);
	});

	it("rejects an empty or non-string name", () => {
		for (const name of ["", undefined, null, 7]) {
			expect(
				() => camp(name as never, { envType: "development" }),
				String(name),
			).toThrowError(TypeError);
		}
	});

	it("rejects a non-object config", () => {
		expect(() => camp("prod", "prod" as never)).toThrowError(
			/camp config must be an object/u,
		);
		// Arrays are objects to `typeof`; treating one as a config would read
		// every option as undefined and silently produce a default Camp.
		expect(() => camp("prod", [] as never)).toThrowError(
			/camp config must be an object/u,
		);
	});

	it("preserves the Camp's authored id, including provider names", () => {
		expect(camp("prod-aws", { envType: "prod-aws" }).id).toBe("prod-aws");
		expect(camp("prod-azure", { envType: "prod-azure" }).id).toBe("prod-azure");
	});

	it("keeps a name that is only a provider word", () => {
		// A Camp can be named for a local environment.
		// Stripping it would leave an empty id, so the whole-match case is
		// deliberately preserved.
		expect(camp("local", { envType: "development" }).id).toBe("local");
		expect(camp("aws", { envType: "aws" }).id).toBe("aws");
	});

	it("does not strip a provider word that is not a suffix", () => {
		expect(camp("aws-prod", { envType: "aws-prod" }).id).toBe("aws-prod");
		expect(camp("production", { envType: "production" }).id).toBe("production");
	});
});

describe("camp() — explicit envType", () => {
	it.each([
		"prod",
		"dev",
		"pr-42",
		"yard/custom",
	])("requires an authored environment type for %s", (name) => {
		// @ts-expect-error A JavaScript caller can omit the required options.
		expect(() => camp(name)).toThrow(/envType/);
		// @ts-expect-error A JavaScript caller can omit the required envType.
		expect(() => camp(name, {})).toThrow(/envType/);
	});
	it.each([
		"",
		" \t",
		null,
		7,
	])("refuses an invalid environment type %j", (value) => {
		// @ts-expect-error A JavaScript caller can pass a malformed envType.
		expect(() => camp("prod", { envType: value })).toThrow(/envType/);
	});
	it("keeps the declared type, including custom types and qualified Camp names", () => {
		expect(camp("yard/prod", { envType: "ephemeral" }).envType).toBe(
			"ephemeral",
		);
		expect(camp("dev", { envType: "canary" }).envType).toBe("canary");
	});
});

describe("camp() — tier", () => {
	it("accepts every named tier and omits the field when absent", () => {
		// `CAMP_TIERS` is a frozen record, not an array — the values are the
		// wire form and appear in Camp ids.
		for (const tier of Object.values(CAMP_TIERS)) {
			expect(camp("prod", { envType: "production", tier }).tier, tier).toBe(
				tier,
			);
		}
		expect(Object.values(CAMP_TIERS)).toEqual([
			"edge",
			"app",
			"data",
			"untrusted",
			"ops",
		]);
		// Absent, not null: a Camp that segments on some other axis has no tier,
		// and a null would read as a tier value to anything doing a key check.
		expect(Object.hasOwn(camp("prod", { envType: "production" }), "tier")).toBe(
			false,
		);
	});

	it("refuses an unknown tier rather than inferring one", () => {
		try {
			camp("prod", { envType: "production", tier: "database" as never });
			expect.unreachable("an unknown tier must be refused");
		} catch (error) {
			expect(codeOf(error)).toBe("CAMP_TIER_UNKNOWN");
			expect((error as { remediation?: string }).remediation).toMatch(
				/CAMP_TIERS/u,
			);
		}
	});
});

describe("camp() — provider neutrality", () => {
	it("refuses to own a Bindle", () => {
		try {
			camp("prod", { envType: "production", bindle: {} } as never);
			expect.unreachable("a Camp must not own a Bindle");
		} catch (error) {
			// Ownership belongs on the deployment request. A Camp that owned one
			// would make the Bindle undeployable to a second Camp.
			expect(codeOf(error)).toBe(CAMP_BINDLE_OWNERSHIP_FORBIDDEN);
			expect((error as { remediation?: string }).remediation).toMatch(
				/deploy\(bindle/u,
			);
		}
	});

	it("refuses each legacy provider-selection key", () => {
		for (const key of ["defaultProvider", "tiers", "bindings"]) {
			expectMigrationRefusal(
				() => camp("prod", { envType: "production", [key]: {} } as never),
				/must not select a cloud provider/u,
			);
		}
	});

	it("refuses a provider-specific label", () => {
		for (const key of ["provider", "providerId", "resolverId", "ProviderId"]) {
			expectMigrationRefusal(
				() =>
					camp("prod", {
						envType: "production",
						labels: { [key]: "aws" },
					} as never),
				/provider-specific label forbidden/u,
			);
		}
	});

	it("refuses a non-string label value", () => {
		expect(() =>
			camp("prod", { envType: "production", labels: { team: 7 } } as never),
		).toThrowError(/label team must be a string/u);
	});

	it("refuses every provider account identifier as a property key", () => {
		for (const key of [
			"provider",
			"providerId",
			"subscriptionId",
			"accountId",
			"projectId",
			"resourceGroup",
			"SUBSCRIPTIONID",
		]) {
			// `subscriptionId`/`resourceGroup` are Azure, `projectId` is GCP,
			// `accountId` is AWS and Cloudflare. A Camp carrying any of them is no
			// longer placeable anywhere else — which is the leak this module
			// exists to prevent, and which `@hobo/bindles` already refuses for the
			// same key set.
			expectMigrationRefusal(
				() =>
					camp("prod", {
						envType: "production",
						resourceMappings: [
							{ selector: { resourceName: "db" }, properties: { [key]: "x" } },
						],
					} as never),
				/provider-specific property key forbidden/u,
			);
		}
	});

	it("drops resolverId from properties instead of refusing it", () => {
		// It is a first-class field on the rule, so an author who spelled it as a
		// property gets the field they meant rather than an error — and the
		// property does not shadow it.
		const result = camp("prod", {
			envType: "production",
			resourceMappings: [
				{
					selector: { resourceName: "db" },
					resolverId: "sqlite",
					properties: { resolverId: "postgres", size: "small" },
				},
			],
		} as never);
		expect(result.resourceMappings[0]?.resolverId).toBe("sqlite");
		expect(result.resourceMappings[0]?.properties).toEqual({ size: "small" });
	});

	it("refuses a resource mapping that carries a provider field", () => {
		for (const key of ["provider", "providerId"]) {
			expectMigrationRefusal(
				() =>
					camp("prod", {
						envType: "production",
						resourceMappings: [{ selector: {}, [key]: "aws" }],
					} as never),
				/must not include provider/u,
			);
		}
	});
});

describe("camp() — canonicalization", () => {
	it("sorts, de-duplicates and drops empties from require and prefer", () => {
		const result = camp("prod", {
			envType: "production",
			require: ["b", "a", "b", "", "c"],
			prefer: ["z", "y", "y"],
		} as never);
		// Canonical order is what makes two authors who listed the same
		// capabilities differently produce the same Camp — and therefore the same
		// placement receipt.
		expect(result.require).toEqual(["a", "b", "c"]);
		expect(result.prefer).toEqual(["y", "z"]);
	});

	it("ignores a non-array require or prefer rather than throwing", () => {
		// Tolerated because these arrive from hand-written topology files; the
		// canonical empty list is a safer read than a crash mid-parse.
		const result = camp("prod", {
			envType: "production",
			require: "a",
			prefer: 7,
		} as never);
		expect(result.require).toEqual([]);
		expect(result.prefer).toEqual([]);
	});

	it("drops non-string members from a capability list", () => {
		expect(
			camp("prod", { envType: "production", require: ["a", 7, null] } as never)
				.require,
		).toEqual(["a"]);
	});

	it("sorts label keys", () => {
		const result = camp("prod", {
			envType: "production",
			labels: { zeta: "1", alpha: "2" },
		});
		expect(Object.keys(result.labels)).toEqual(["alpha", "zeta"]);
	});

	it("produces an identical Camp regardless of authoring order", () => {
		const a = camp("prod", {
			envType: "production",
			require: ["b", "a"],
			labels: { z: "1", a: "2" },
			prefer: ["q"],
		});
		const b = camp("prod", {
			envType: "production",
			prefer: ["q"],
			labels: { a: "2", z: "1" },
			require: ["a", "b"],
		});
		expect(JSON.stringify(a)).toBe(JSON.stringify(b));
	});
});

describe("camp() — runtime requirements", () => {
	it("prefers an explicit runtimeRequirements list", () => {
		expect(
			camp("prod", {
				envType: "production",
				runtimeRequirements: ["wasm", "node"],
			} as never).runtimeRequirements,
		).toEqual(["node", "wasm"]);
	});

	it("refuses the singular runtime option", () => {
		expect(() =>
			camp("prod", { envType: "production", runtime: "wasm" } as never),
		).toThrow(/runtimeRequirements/);
	});
});

describe("camp() — resolver config", () => {
	it("defaults to the shared empty config", () => {
		const result = camp("prod", { envType: "production" });
		expect(result.resolverConfig.pins).toEqual([]);
		expect(result.resolverConfig.require).toEqual([]);
		expect(result.resolverConfig.properties).toEqual({});
	});

	it("parses pins and canonicalizes the rest", () => {
		const result = camp("prod", {
			envType: "production",
			resolverConfig: {
				pins: [{ slot: "kv", resolverId: "sqlite" }],
				require: ["b", "a"],
				properties: { z: 1, a: 2 },
				labels: { team: "core" },
			},
		} as never);
		expect(result.resolverConfig.pins).toEqual([
			{ slot: "kv", resolverId: "sqlite" },
		]);
		expect(result.resolverConfig.require).toEqual(["a", "b"]);
		expect(Object.keys(result.resolverConfig.properties)).toEqual(["a", "z"]);
	});

	it("refuses a pin missing either half", () => {
		for (const pin of [{ slot: "kv" }, { resolverId: "sqlite" }, {}, null]) {
			// A pin with no resolverId pins nothing; a pin with no slot pins
			// everything. Both are silently wrong at resolution time.
			expect(() =>
				camp("prod", {
					envType: "production",
					resolverConfig: { pins: [pin] },
				} as never),
			).toThrowError(/resolver pin requires slot and resolverId/u);
		}
	});

	it("refuses two pins for the same slot", () => {
		// Last-writer-wins would make resolution depend on authoring order, which
		// is exactly what the rest of this module works to eliminate.
		expect(() =>
			camp("prod", {
				envType: "production",
				resolverConfig: {
					pins: [
						{ slot: "kv", resolverId: "sqlite" },
						{ slot: "kv", resolverId: "redis" },
					],
				},
			} as never),
		).toThrowError(/duplicate resolver pin slot: kv/u);
	});

	it("refuses a property value that is not JSON-safe", () => {
		expect(() =>
			camp("prod", {
				envType: "production",
				resolverConfig: { properties: { fn: () => 1 } },
			} as never),
		).toThrowError(/must be JSON-safe/u);
	});

	it("keeps nested JSON property values, canonicalizing objects at depth", () => {
		const result = camp("prod", {
			envType: "production",
			resolverConfig: {
				properties: {
					nested: { z: 1, a: [true, null, "s"] },
				},
			},
		} as never);
		expect(
			Object.keys(result.resolverConfig.properties.nested as object),
		).toEqual(["a", "z"]);
	});
});

describe("camp() — resource mappings", () => {
	it("canonicalizes each rule and freezes it", () => {
		const result = camp("prod", {
			envType: "production",
			resourceMappings: [
				{
					selector: { resourceKind: "kv" },
					definitionId: "def-1",
					className: "kv",
					require: ["b", "a"],
					prefer: ["y"],
					properties: { z: 1, a: 2 },
				},
			],
		} as never);
		const rule = result.resourceMappings[0];
		expect(rule?.require).toEqual(["a", "b"]);
		expect(rule?.definitionId).toBe("def-1");
		expect(rule?.className).toBe("kv");
		expect(Object.isFrozen(rule)).toBe(true);
	});

	it("omits optional rule fields that were not supplied", () => {
		const rule = camp("prod", {
			envType: "production",
			resourceMappings: [{ selector: {} }],
		} as never).resourceMappings[0];
		// Absent rather than undefined-valued, so a serialized topology does not
		// carry keys the author never wrote.
		expect(Object.hasOwn(rule ?? {}, "definitionId")).toBe(false);
		expect(Object.hasOwn(rule ?? {}, "className")).toBe(false);
	});

	it("refuses a rule with no selector object", () => {
		for (const rule of [{}, { selector: "all" }, null, "rule"]) {
			expect(() =>
				camp("prod", {
					envType: "production",
					resourceMappings: [rule],
				} as never),
			).toThrowError(/resource mapping requires selector object/u);
		}
	});

	it("ignores a non-array resourceMappings", () => {
		expect(
			camp("prod", { envType: "production", resourceMappings: {} } as never)
				.resourceMappings,
		).toEqual([]);
	});
});

describe("attachCampToYard", () => {
	it("namespaces identity under the Yard and derives the provider", () => {
		const attached = attachCampToYard(camp("prod", { envType: "production" }), {
			yardId: "eu",
			providerId: "aws",
		});
		// Canonical identity is `<yardId>/<campId>` so the same Camp attached to
		// two Yards is two distinct placements rather than one ambiguous one.
		expect(attached.id).toBe("eu/prod");
		expect(attached.name).toBe("eu/prod");
		expect(attached.derivedProviderId).toBe("aws");
		expect(attached.enclosingYardId).toBe("eu");
		expect(Object.isFrozen(attached)).toBe(true);
	});

	it("is idempotent for the same provider", () => {
		const once = attachCampToYard(camp("prod", { envType: "production" }), {
			yardId: "eu",
			providerId: "aws",
		});
		// Re-attaching under the same provider must not refuse — but note the id
		// nests again, which is why callers attach once.
		expect(() =>
			attachCampToYard(once, { yardId: "eu", providerId: "aws" }),
		).not.toThrow();
	});

	it("refuses a provider that disagrees with one already derived", () => {
		const attached = attachCampToYard(camp("prod", { envType: "production" }), {
			yardId: "eu",
			providerId: "aws",
		});
		// The Yard fixes the provider. A Camp that ended up with two would be
		// deployed to whichever one the reader happened to look at.
		expectMigrationRefusal(
			() => attachCampToYard(attached, { yardId: "us", providerId: "gcp" }),
			/disagrees with Yard provider/u,
		);
	});

	it("refuses a non-Camp, an empty yardId and an empty providerId", () => {
		expect(() =>
			attachCampToYard({ kind: "yard" } as never, {
				yardId: "eu",
				providerId: "aws",
			}),
		).toThrowError(/expects a Camp object/u);
		expect(() =>
			attachCampToYard(undefined as never, { yardId: "eu", providerId: "aws" }),
		).toThrowError(/expects a Camp object/u);
		expect(() =>
			attachCampToYard(camp("prod", { envType: "production" }), {
				yardId: "",
				providerId: "aws",
			}),
		).toThrowError(/yard id must be a non-empty string/u);
		expect(() =>
			attachCampToYard(camp("prod", { envType: "production" }), {
				yardId: "eu",
				providerId: "",
			}),
		).toThrowError(/provider id must be a non-empty string/u);
	});

	it("merges resolver config, with the Yard overlay winning per slot", () => {
		const base = camp("prod", {
			envType: "production",
			resolverConfig: {
				pins: [{ slot: "kv", resolverId: "sqlite" }],
				require: ["a"],
				properties: { shared: "camp", campOnly: "1" },
				labels: { team: "core" },
			},
		} as never);
		const attached = attachCampToYard(base, {
			yardId: "eu",
			providerId: "aws",
			resolverConfig: {
				pins: [{ slot: "kv", resolverId: "dynamo" }],
				require: ["b"],
				properties: { shared: "yard" },
				labels: { region: "eu" },
			},
		} as never);
		// The Yard is the more specific scope, so its pin for a slot replaces the
		// Camp's rather than duplicating it — a duplicate would trip the
		// duplicate-slot guard and make a legitimate attachment impossible.
		expect(attached.resolverConfig.pins).toEqual([
			{ slot: "kv", resolverId: "dynamo" },
		]);
		// Capability lists union rather than replace: both scopes' requirements
		// have to hold.
		expect(attached.resolverConfig.require).toEqual(["a", "b"]);
		expect(attached.resolverConfig.properties.shared).toBe("yard");
		expect(attached.resolverConfig.properties.campOnly).toBe("1");
		expect(attached.resolverConfig.labels).toEqual({
			region: "eu",
			team: "core",
		});
	});

	it("keeps the Camp's mappings when the Yard supplies none", () => {
		const base = camp("prod", {
			envType: "production",
			resourceMappings: [{ selector: { resourceKind: "kv" } }],
		} as never);
		const attached = attachCampToYard(base, {
			yardId: "eu",
			providerId: "aws",
		});
		// Absent means "no opinion", not "clear them" — otherwise attaching a
		// Camp would silently drop its own resource mappings.
		expect(attached.resourceMappings).toEqual(base.resourceMappings);
	});

	it("replaces the Camp's mappings when the Yard supplies its own", () => {
		const attached = attachCampToYard(
			camp("prod", {
				envType: "production",
				resourceMappings: [{ selector: { resourceKind: "kv" } }],
			} as never),
			{
				yardId: "eu",
				providerId: "aws",
				resourceMappings: [{ selector: { resourceName: "db" } }],
			} as never,
		);
		expect(attached.resourceMappings).toHaveLength(1);
		expect(attached.resourceMappings[0]?.selector).toEqual({
			resourceName: "db",
		});
	});

	it("applies the neutrality guards to Yard-supplied mappings too", () => {
		expectMigrationRefusal(
			() =>
				attachCampToYard(camp("prod", { envType: "production" }), {
					yardId: "eu",
					providerId: "aws",
					resourceMappings: [{ selector: {}, providerId: "aws" }],
				} as never),
			/must not include provider/u,
		);
	});
});

describe("withResolvers", () => {
	it("appends pins to an existing config", () => {
		const result = withResolvers(camp("prod", { envType: "production" }), {
			kv: "sqlite",
			blob: "fs",
		});
		expect(result.resolverConfig.pins).toEqual([
			{ slot: "kv", resolverId: "sqlite" },
			{ slot: "blob", resolverId: "fs" },
		]);
		expect(Object.isFrozen(result)).toBe(true);
	});

	it("refuses a pin that collides with one already present", () => {
		const base = camp("prod", {
			envType: "production",
			resolverConfig: { pins: [{ slot: "kv", resolverId: "sqlite" }] },
		} as never);
		// Same reason as the parse-time guard: silently overriding would make
		// resolution depend on which call happened last.
		expect(() => withResolvers(base, { kv: "redis" })).toThrowError(
			/duplicate resolver pin slot: kv/u,
		);
	});

	it("refuses a non-Camp", () => {
		expect(() => withResolvers({} as never, {})).toThrowError(
			/expects a Camp object/u,
		);
	});

	it("leaves the original Camp untouched", () => {
		const base = camp("prod", { envType: "production" });
		withResolvers(base, { kv: "sqlite" });
		// The input is frozen, so a mutating implementation would throw in strict
		// mode — but this pins the intent rather than relying on the freeze.
		expect(base.resolverConfig.pins).toEqual([]);
	});
});

describe("campToContract", () => {
	it("reduces a Camp to its portable shape", () => {
		const shape = campToContract(
			camp("prod", {
				envType: "production",
				require: ["a"],
				labels: { team: "core" },
			}),
		);
		expect(shape).toEqual({
			id: "prod",
			env: "prod",
			envType: "production",
			require: ["a"],
			prefer: [],
			labels: { team: "core" },
			runtimeRequirements: [],
		});
		// No provider, no Yard, no resolver config: the shape is what travels to
		// a different topology, so anything placement-specific must not be in it.
		expect(Object.hasOwn(shape, "derivedProviderId")).toBe(false);
		expect(Object.hasOwn(shape, "resolverConfig")).toBe(false);
		expect(Object.isFrozen(shape)).toBe(true);
	});

	it("uses the local id for an attached Camp", () => {
		const attached = attachCampToYard(camp("prod", { envType: "production" }), {
			yardId: "eu",
			providerId: "aws",
		});
		// `eu/prod` is an identity within one topology. Carrying it into a shape
		// would make the shape unusable in a topology with a different Yard.
		expect(campToContract(attached).id).toBe("prod");
	});
});
