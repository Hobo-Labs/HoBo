import assert from "node:assert/strict";
import { test } from "vitest";

import {
	matchResourceOfferings,
	type ResourceOffering,
	type ResourceOfferingProfile,
	resolveResourceOfferings,
} from "../src/ports/offering-resolution.js";

const RESOURCE_CLASS = "data-store";

function native(
	id: string,
	overrides: Partial<ResourceOffering> = {},
): ResourceOffering {
	return {
		id,
		stability: "stable",
		fidelity: "real",
		features: [],
		...overrides,
	};
}

function profile(
	provider: string,
	offerings: readonly ResourceOffering[],
	fallbacks: readonly string[] = [],
): ResourceOfferingProfile {
	return { provider, offerings, fallbacks };
}

test.each([
	["fallback only", profile("p", [native("sql")], ["pitr"])],
	[
		"simulated",
		profile("p", [native("sql"), native("pitr", { fidelity: "simulated" })]),
	],
	[
		"mocked",
		profile("p", [native("sql"), native("pitr", { fidelity: "mocked" })]),
	],
	[
		"camp-only",
		profile("p", [native("sql"), native("pitr", { fidelity: "camp-only" })]),
	],
	[
		"experimental",
		profile("p", [
			native("sql"),
			native("pitr", { stability: "experimental" }),
		]),
	],
])("require rejects a %s offering that prefer accepts", (reason, candidate) => {
	const features = ["sql", "pitr"];
	assert.deepEqual(
		matchResourceOfferings(RESOURCE_CLASS, candidate, {
			features,
			negotiation: "require",
		}),
		{
			kind: "none",
			missing: ["pitr"],
			remediation: `provider p lacks required data-store offerings: pitr (${reason})`,
		},
	);
	assert.notEqual(
		matchResourceOfferings(RESOURCE_CLASS, candidate, { features }).kind,
		"none",
	);
});

test("require accepts a preview offering but resolves to a stable provider first", () => {
	const preview = profile("early", [native("sql", { stability: "preview" })]);
	const stable = profile("settled", [native("sql")]);
	const provider = (
		profiles: readonly ResourceOfferingProfile[],
		negotiation: "prefer" | "require",
	) => {
		const resolved = resolveResourceOfferings(RESOURCE_CLASS, profiles, {
			features: ["sql"],
			negotiation,
		});
		return resolved.kind === "resolved" ? resolved.provider : undefined;
	};
	assert.equal(provider([preview], "require"), "early");
	assert.equal(provider([preview, stable], "require"), "settled");
	assert.equal(provider([preview, stable], "prefer"), "early");
});

test("an unrelated preview offering does not demote a provider", () => {
	const mixed = profile("mixed", [
		native("sql"),
		native("replica", { stability: "preview" }),
	]);
	const resolved = resolveResourceOfferings(
		RESOURCE_CLASS,
		[mixed, profile("settled", [native("sql")])],
		{ features: ["sql"], negotiation: "require" },
	);
	assert.equal(resolved.kind === "resolved" && resolved.provider, "mixed");
});

test("unresolved remediation names the providers that offer each feature", () => {
	const resolved = resolveResourceOfferings(
		RESOURCE_CLASS,
		[
			profile("relational", [native("sql"), native("replica")]),
			profile("archive", [native("pitr")], ["sql"]),
			profile("ledger", [native("sql")]),
		],
		{ features: ["sql", "replica", "pitr", "mesh"], negotiation: "require" },
	);
	assert.deepEqual(resolved, {
		kind: "unresolved",
		missing: ["pitr", "mesh"],
		remediation:
			"no registered provider satisfies the requested data-store offerings: sql from relational or ledger; replica from relational; pitr from archive; mesh from no registered provider",
	});
});

test("unresolved remediation says why a registered provider does not qualify", () => {
	const resolved = resolveResourceOfferings(
		RESOURCE_CLASS,
		[
			profile("emulator", [native("pitr", { fidelity: "simulated" })]),
			profile("operator", [native("sql")], ["pitr"]),
		],
		{ features: ["pitr"], negotiation: "require" },
	);
	assert.equal(
		resolved.kind === "unresolved" && resolved.remediation,
		"no registered provider satisfies the requested data-store offerings: pitr from no qualifying provider (emulator: simulated, operator: fallback only)",
	);
});
