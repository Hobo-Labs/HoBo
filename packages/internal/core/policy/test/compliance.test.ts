// ADR-0146: the residency policy pack (eu-data-stays-in-eu made real) and
// control→evidence packs with coverage evaluation (ADR-0060 §4 realized).
import assert from "node:assert/strict";
import type { JsonObject, JsonValue } from "@hobo/core/json";
import { test } from "vitest";

import {
	CONTROL_EVIDENCE_PACK_SCHEMA,
	ControlEvidenceParseError,
	evaluateControlCoverage,
	NIST_800_53_SEED_PACK,
	parseControlEvidencePack,
} from "../src/control-evidence-pack.js";
import {
	POLICY_IR_SCHEMA_VERSION,
	parseDecisionRequest,
} from "../src/policy-ir.js";
import { evaluateResidencyPolicy } from "../src/residency-policy-pack.js";
import { GDPR_SEED_PACK, SOC2_SEED_PACK } from "../src/seed-packs.js";

test("eu-data-stays-in-eu: pii landing in us-east-1 is denied with the rule named", () => {
	const decision = evaluateResidencyPolicy({
		classification: "pii",
		verdict: {
			ok: false,
			code: "jurisdiction-not-allowed",
			region: "us-east-1",
			regionJurisdictions: ["us"],
			remediation:
				"region us-east-1 (us) is outside allowed jurisdictions [eu, eea]",
		},
	});
	assert.equal(decision.allowed, false);
	assert.equal(decision.effect, "deny");
	assert.match(decision.reasons[0] ?? "", /'pii' data would land outside/u);
});

test("unregulated data in a mapped-but-disallowed region warns instead of denying", () => {
	const decision = evaluateResidencyPolicy({
		classification: "internal",
		verdict: {
			ok: false,
			code: "jurisdiction-not-allowed",
			region: "us-east-1",
			regionJurisdictions: ["us"],
		},
	});
	assert.equal(decision.allowed, true);
	assert.equal(decision.effect, "warn");
});

test("unmapped regions deny even for unregulated data (fail closed)", () => {
	const decision = evaluateResidencyPolicy({
		classification: "public",
		verdict: {
			ok: false,
			code: "region-unmapped",
			region: "mars-north-1",
			regionJurisdictions: [],
		},
	});
	assert.equal(decision.allowed, false);
});

test("a clean verdict allows and carries residency evidence obligations", () => {
	const decision = evaluateResidencyPolicy({
		classification: "phi",
		verdict: {
			ok: true,
			region: "eu-west-1",
			regionJurisdictions: ["eu", "eea"],
		},
	});
	assert.equal(decision.effect, "allow");
	// SAFETY: assertion required at this I/O or test boundary.
	const obligation = decision.obligations[0] as {
		kind: string;
		jurisdictions: string[];
	};
	assert.equal(obligation.kind, "residency-evidence");
	assert.deepEqual(obligation.jurisdictions, ["eu", "eea"]);
});

test("control-evidence pack parses fail closed", () => {
	assert.throws(
		() => parseControlEvidencePack({ schema: "wrong" }),
		/schema must be/u,
	);
	assert.throws(
		() =>
			parseControlEvidencePack({
				schema: CONTROL_EVIDENCE_PACK_SCHEMA,
				framework: "X",
				version: "1",
				controls: [
					{ controlId: "A", title: "a", status: "implemented", evidence: [] },
				],
			}),
		/at least one evidence ref/u,
	);
});

const EVIDENCE = { kind: "gate", ref: "gate:can-deploy" };
const CONTROL = {
	controlId: "A",
	title: "a",
	status: "implemented",
	evidence: [EVIDENCE],
};
const PACK = {
	schema: CONTROL_EVIDENCE_PACK_SCHEMA,
	framework: "X",
	version: "1",
	controls: [CONTROL],
};
const packWithControl = (control: JsonObject) => ({
	...PACK,
	controls: [{ ...CONTROL, ...control }],
});

test.each<[string, JsonValue, RegExp]>([
	["a pack that is not an object", null, /pack must be an object/u],
	["an unnamed framework", { ...PACK, framework: "" }, /framework must be/u],
	["no controls", { ...PACK, controls: [] }, /controls must be non-empty/u],
	[
		"a control that is not an object",
		{ ...PACK, controls: [null] },
		/control must be an object/u,
	],
	[
		"a repeated control",
		{ ...PACK, controls: [CONTROL, CONTROL] },
		/duplicate controlId A/u,
	],
	[
		"an unnamed control",
		packWithControl({ controlId: "" }),
		/controlId must be/u,
	],
	["an untitled control", packWithControl({ title: "" }), /title must be/u],
	["an unknown status", packWithControl({ status: "done" }), /status must be/u],
	[
		"evidence that is not an object",
		packWithControl({ evidence: [null] }),
		/evidence must be an object/u,
	],
])("control-evidence pack refuses %s", (_case, pack, reason) => {
	assert.throws(
		() => parseControlEvidencePack(pack),
		(error) =>
			error instanceof ControlEvidenceParseError && reason.test(error.message),
	);
});

test.each([
	["event-stream", "event-stream:data.Classified"],
	["gate", "gate:gatekeeper.Decided"],
	["gate", "artifact:ocsf-export"],
	["artifact", "gate:can-deploy"],
	["retention", "event-stream:policy.Decided"],
	["gate", ""],
	["gate", null],
	["policy", "gate:can-deploy"],
])("a pack citing kind %s with ref %s is rejected", (kind, ref) => {
	assert.throws(
		() =>
			parseControlEvidencePack({
				schema: CONTROL_EVIDENCE_PACK_SCHEMA,
				framework: "X",
				version: "1",
				controls: [
					{
						controlId: "A",
						title: "a",
						status: "implemented",
						evidence: [{ kind, ref }],
					},
				],
			}),
		/control A evidence (?:ref .* is not a registered|kind must be)/u,
	);
});

test.each(["partial", "planned"] as const)(
	"coverage: a %s control never counts, whatever evidence is available",
	(status) => {
		const report = evaluateControlCoverage(
			parseControlEvidencePack({
				schema: CONTROL_EVIDENCE_PACK_SCHEMA,
				framework: "X",
				version: "1",
				controls: [
					{
						controlId: "A",
						title: "a",
						status,
						evidence: [{ kind: "artifact", ref: "artifact:ocsf-export" }],
					},
				],
			}),
			["artifact:ocsf-export"],
		);
		assert.equal(report.satisfied, 0);
		assert.deepEqual(report.missing, [
			{ controlId: "A", missingRefs: [`status:${status}`] },
		]);
	},
);

test.each([
	["NIST SP 800-53", NIST_800_53_SEED_PACK, ["AU-6"]],
	["SOC 2", SOC2_SEED_PACK, ["CC7.2"]],
	["GDPR", GDPR_SEED_PACK, ["Art.33"]],
])(
	"%s seed: only the controls citing the OCSF export need it",
	(_name, pack, exported) => {
		const shipped = pack.controls.flatMap((control) =>
			control.evidence.map((entry) => entry.ref),
		);
		assert.deepEqual(
			evaluateControlCoverage(pack, shipped).missing,
			pack.controls
				.filter((control) => control.status !== "implemented")
				.map(({ controlId, status }) => ({
					controlId,
					missingRefs: [`status:${status}`],
				})),
		);
		const withoutExport = evaluateControlCoverage(
			pack,
			shipped.filter((ref) => ref !== "artifact:ocsf-export"),
		);
		assert.deepEqual(
			withoutExport.missing
				.filter((entry) => entry.missingRefs.includes("artifact:ocsf-export"))
				.map((entry) => entry.controlId),
			exported,
		);
	},
);

test("coverage: missing evidence is named per control", () => {
	const report = evaluateControlCoverage(NIST_800_53_SEED_PACK, [
		"event-stream:policy.Decided",
	]);
	const ac3 = report.missing.find((entry) => entry.controlId === "AC-3");
	assert.ok(ac3);
	assert.deepEqual(ac3.missingRefs, ["event-stream:gatekeeper.Decided"]);
	assert.ok(report.coverage < 0.2);
});

test("seed packs parsed at module load are frozen and schema-pinned", () => {
	for (const pack of [SOC2_SEED_PACK, GDPR_SEED_PACK]) {
		assert.equal(pack.schema, CONTROL_EVIDENCE_PACK_SCHEMA);
		assert.ok(Object.isFrozen(pack));
		assert.ok(Object.isFrozen(pack.controls));
	}
});

test("policy IR types context.dataClassifications (ADR-0146)", () => {
	const base = {
		schemaVersion: POLICY_IR_SCHEMA_VERSION,
		subject: { kind: "user", id: "u1" },
		action: "deploy",
		resource: { kind: "bindle", id: "b1" },
		phase: "plan",
	};
	const ok = parseDecisionRequest({
		...base,
		context: { dataClassifications: ["pii", "phi"] },
	});
	assert.deepEqual(ok.context, { dataClassifications: ["pii", "phi"] });

	assert.throws(
		() =>
			parseDecisionRequest({
				...base,
				context: { dataClassifications: "pii" },
			}),
		/invalid-data-classifications/u,
	);
	assert.throws(
		() =>
			parseDecisionRequest({
				...base,
				context: { dataClassifications: ["pii", "made-up"] },
			}),
		/unknown-data-classification/u,
	);
});
