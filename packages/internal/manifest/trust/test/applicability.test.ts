import {
	INAPPLICABLE_CHECKS,
	type InapplicableChecks,
} from "@hobo/manifest-request";
import { describe, expect, it } from "vitest";

import {
	computeEvidenceDigest,
	DEFAULT_TRUST_REQUIREMENT,
	DOCUMENTED_LIFETIME_CHECK,
	DOCUMENTED_LIFETIME_TOLERANCE_MS,
	type DocumentedLifetime,
	evaluateTrust,
	evaluateTrustBundle,
	parseTrustEvidence,
	parseTrustRequirement,
	type TrustEvidenceInput,
	type TrustProduct,
	type TrustRequirement,
} from "../src/index.js";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const TESTED_AT = Date.UTC(2026, 7, 9);
const NOW = TESTED_AT + DAY;
const SOURCE = {
	url: "https://docs.example.com/anonymous",
	checkedAt: "2026-08-08",
};
const VERIFIER = { id: "test/v1", verify: () => "valid" } as const;

const PRODUCT: TrustProduct = {
	definitionId: "example.static-site/v1",
	continuity: {
		endpoint: "preserved",
		data: "preserved",
		credentials: "revoked",
	},
	migrationProfiles: [],
	structuredCapabilities: {
		bootstrap: "anonymous-claimable",
		expirySource: "documented-window",
		claimDeadlineHours: 1,
	},
	supportsExport: false,
	supportsRotation: false,
	inapplicableChecks: INAPPLICABLE_CHECKS,
};

const LIFETIME: DocumentedLifetime = {
	source: "provider-documentation",
	...SOURCE,
	windowMs: HOUR,
	createdAtMs: TESTED_AT,
	lastSeenAtMs: TESTED_AT + 59 * 60 * 1000,
	goneAtMs: TESTED_AT + HOUR + 60 * 1000,
};

function evidence(patch: Partial<TrustEvidenceInput> = {}) {
	const draft = {
		schemaVersion: "hobo.trust-evidence/v1",
		providerId: "example",
		productDefinitionId: PRODUCT.definitionId,
		adapterVersion: "1.0.0",
		providerClass: "established",
		testedAt: TESTED_AT,
		expiresAt: TESTED_AT + 30 * DAY,
		checks: {
			"bootstrap.official-contract": "pass",
			"claim.documented-contract": "pass",
			"claim.verification": "pass",
			"lifecycle.cleanup": "pass",
		},
		creatorAuthorityAfterClaim: "rotatable",
		claimActionCount: 1,
		realizations: ["native"],
		sponsorBacked: false,
		inapplicableChecks: INAPPLICABLE_CHECKS,
		documentedLifetime: LIFETIME,
		signature: "sig:test",
		sourceRefs: [SOURCE],
		evidenceDigest: "",
		...patch,
	} satisfies TrustEvidenceInput;
	return parseTrustEvidence({
		...draft,
		evidenceDigest: computeEvidenceDigest(draft),
	});
}

function silent(omit: "inapplicableChecks" | "documentedLifetime" | "both") {
	const { inapplicableChecks, documentedLifetime, ...rest } = evidence();
	const kept = {
		...(omit === "documentedLifetime" ? { inapplicableChecks } : undefined),
		...(omit === "inapplicableChecks" ? { documentedLifetime } : undefined),
	};
	const draft = { ...rest, ...kept } as TrustEvidenceInput;
	return parseTrustEvidence({
		...draft,
		evidenceDigest: computeEvidenceDigest(draft),
	});
}

const without = (check: string): InapplicableChecks =>
	Object.fromEntries(
		Object.entries(INAPPLICABLE_CHECKS).filter(([name]) => name !== check),
	);

const judge = (
	record = evidence(),
	product: TrustProduct | undefined = PRODUCT,
	requirement: TrustRequirement = DEFAULT_TRUST_REQUIREMENT,
	nowMs = NOW,
) => evaluateTrust(record, requirement, nowMs, VERIFIER, product);

const reasonsOf = (...args: Parameters<typeof judge>) =>
	judge(...args).reasons.map(({ code, detail }) => `${code}: ${detail}`);

describe("checks the product definition says cannot apply", () => {
	it("accepts evidence that matches the definition exactly", () => {
		expect(reasonsOf()).toEqual([]);
		expect(judge().selectable).toBe(true);
	});

	it("refuses excused checks when nobody supplies the definition", () => {
		const verdict = evaluateTrust(
			evidence(),
			DEFAULT_TRUST_REQUIREMENT,
			NOW,
			VERIFIER,
		);
		expect(verdict.selectable).toBe(false);
		expect(verdict.reasons).toHaveLength(
			Object.keys(INAPPLICABLE_CHECKS).length,
		);
	});

	it("refuses a check the definition does not excuse", () => {
		const check = "migration.export-integrity-digest";
		expect(
			reasonsOf(evidence(), { ...PRODUCT, inapplicableChecks: without(check) }),
		).toEqual([
			`CONFORMANCE_FAILED: check ${check} is recorded as inapplicable, but the product definition says it applies`,
		]);
	});

	it("refuses evidence that stays silent about an excused check", () => {
		const check = "bootstrap.proof-of-work-bounded";
		expect(reasonsOf(evidence({ inapplicableChecks: without(check) }))).toEqual(
			[
				`CONFORMANCE_FAILED: the product definition says check ${check} is inapplicable (no-proof-of-work), but the evidence does not record that`,
			],
		);
	});

	it("refuses a definition that excuses a check its own facts say applies", () => {
		for (const patch of [
			{ supportsExport: true },
			{ migrationProfiles: ["migration.site-copy/v1"] },
			{ supportsRotation: true },
			{ continuity: { ...PRODUCT.continuity, credentials: "retained" } },
			{
				structuredCapabilities: {
					...PRODUCT.structuredCapabilities,
					bootstrap: "proof-of-work",
				},
			},
			{
				structuredCapabilities: {
					...PRODUCT.structuredCapabilities,
					expirySource: "provider-reported",
				},
			},
		] as const) {
			const verdict = judge(evidence(), { ...PRODUCT, ...patch });
			expect(verdict.selectable).toBe(false);
			expect(verdict.reasons[0]?.detail).toContain("cannot be excused by");
		}
	});

	it("refuses a definition and evidence that agree to excuse a claim check", () => {
		const forged = {
			...INAPPLICABLE_CHECKS,
			"claim.verification": "no-export-path",
		} as InapplicableChecks;
		expect(() => evidence({ inapplicableChecks: forged })).toThrow(
			"applies to every product",
		);
		expect(
			reasonsOf(evidence(), { ...PRODUCT, inapplicableChecks: forged }),
		).toEqual([
			"CONFORMANCE_FAILED: check claim.verification applies to every product and cannot be excused",
		]);
	});

	it("still refuses failed and unknown checks", () => {
		for (const outcome of ["fail", "unknown"] as const) {
			const checks = { ...evidence().checks, "claim.verification": outcome };
			expect(reasonsOf(evidence({ checks }))).toEqual([
				`CONFORMANCE_FAILED: check claim.verification is ${outcome}`,
			]);
		}
	});

	it("does not satisfy a requirement that demands the check", () => {
		const demanding = parseTrustRequirement({
			...DEFAULT_TRUST_REQUIREMENT,
			requireExportProfile: true,
			requiredChecks: ["migration.export-integrity-digest"],
		});
		expect(
			judge(evidence(), PRODUCT, demanding).reasons.map(({ code }) => code),
		).toEqual(["CONFORMANCE_FAILED", "MIGRATION_REQUIRED_BUT_UNAVAILABLE"]);
	});

	it("refuses the definition of another product", () => {
		expect(
			reasonsOf(evidence(), { ...PRODUCT, definitionId: "example.other/v1" }),
		).toEqual([
			"CONFORMANCE_FAILED: evidence describes example.static-site/v1, not example.other/v1",
		]);
	});

	it("signs what it excuses", () => {
		const signed = evidence();
		const altered = {
			...signed,
			documentedLifetime: { ...LIFETIME, goneAtMs: LIFETIME.goneAtMs - 1 },
		};
		expect(judge(altered).reasons.map(({ code }) => code)).toEqual([
			"EVIDENCE_DIGEST_MISMATCH",
			"EVIDENCE_UNSIGNED",
		]);
	});

	it("reaches the bundle gate", () => {
		const bundle = (product?: TrustProduct) =>
			evaluateTrustBundle({
				subjects: [
					{
						subjectId: PRODUCT.definitionId,
						evidence: evidence(),
						...(product !== undefined ? { product } : undefined),
					},
				],
				requirement: DEFAULT_TRUST_REQUIREMENT,
				nowMs: NOW,
				verifier: VERIFIER,
			});
		expect(bundle(PRODUCT).selectable).toBe(true);
		expect(bundle().selectable).toBe(false);
	});
});

describe("a lifetime only the provider's documentation states", () => {
	const lasting = (patch: Partial<DocumentedLifetime>) =>
		evidence({ documentedLifetime: { ...LIFETIME, ...patch } });

	it("is never recorded beside an expiry the provider reported", () => {
		expect(() =>
			evidence({
				checks: { [DOCUMENTED_LIFETIME_CHECK]: "pass" },
			}),
		).toThrow("both as run and as inapplicable");
		expect(() =>
			evidence({ inapplicableChecks: without(DOCUMENTED_LIFETIME_CHECK) }),
		).toThrow("an expiry the provider reports always wins");
	});

	it("needs the observation as well as the excuse", () => {
		expect(() => silent("documentedLifetime")).toThrow(
			"only with a documentedLifetime",
		);
	});

	it("must cite a source of the evidence with the same check date", () => {
		for (const patch of [
			{ url: "https://docs.example.com/other" },
			{ checkedAt: "2026-08-09" },
		]) {
			expect(() => lasting(patch)).toThrow("must cite one of the evidence");
		}
	});

	it("must have seen the resource before it was gone", () => {
		for (const patch of [
			{ lastSeenAtMs: TESTED_AT - 1 },
			{ lastSeenAtMs: LIFETIME.goneAtMs },
		]) {
			expect(() => lasting(patch)).toThrow("created, then seen, then gone");
		}
	});

	it("refuses a resource that outlived its documented lifetime", () => {
		const latest = TESTED_AT + HOUR + DOCUMENTED_LIFETIME_TOLERANCE_MS;
		expect(reasonsOf(lasting({ goneAtMs: latest }))).toEqual([]);
		expect(reasonsOf(lasting({ goneAtMs: latest + 1 }))).toEqual([
			expect.stringContaining("CONFORMANCE_FAILED: the resource was not"),
		]);
	});

	it("refuses a window the product definition does not declare", () => {
		expect(reasonsOf(lasting({ windowMs: 2 * HOUR }))).toEqual([
			expect.stringContaining("the product definition declares 3600000ms"),
		]);
	});

	it("refuses an observation older than the requirement allows", () => {
		const early = TESTED_AT - 40 * DAY;
		expect(
			reasonsOf(
				lasting({
					createdAtMs: early,
					lastSeenAtMs: early + 1,
					goneAtMs: early + HOUR,
				}),
			),
		).toEqual([expect.stringContaining("outside the accepted evidence age")]);
	});

	it("refuses once a person's reading of the page has expired", () => {
		const sourced = (checkedAt: string) =>
			evidence({
				sourceRefs: [{ ...SOURCE, checkedAt }],
				documentedLifetime: { ...LIFETIME, checkedAt },
			});
		const lastDay = "2026-05-13";
		expect(reasonsOf(sourced(lastDay))).toEqual([]);
		expect(reasonsOf(sourced("2026-05-12"))).toEqual([
			"EVIDENCE_STALE: the documented lifetime was last checked on 2026-05-12; that check has expired",
		]);
		for (const unusable of ["2026-08-11", "2026-02-31"]) {
			expect(reasonsOf(sourced(unusable))).toEqual([
				expect.stringContaining("has no usable check date"),
			]);
		}
	});
});
