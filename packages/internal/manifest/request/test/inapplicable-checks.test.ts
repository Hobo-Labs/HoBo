import type { JsonObject } from "@hobo/core";
import { describe, expect, it } from "vitest";

import {
	canonicalSelectionCandidateJson,
	fromSelectionCandidateRecord,
	INAPPLICABLE_CHECK_REASONS,
	INAPPLICABLE_CHECKS,
	inapplicableCheckRefusal,
	parseSelectionCandidate,
	SelectionCandidateError,
	toSelectionCandidateRecord,
} from "../src/index.js";
import { BASE_CANDIDATE } from "./fixtures.js";

const STATIC_SITE = {
	...BASE_CANDIDATE,
	migrationProfiles: [],
	structuredCapabilities: {
		bootstrap: "anonymous-claimable",
		expirySource: "documented-window",
		claimDeadlineHours: 1,
	},
	continuity: {
		endpoint: "preserved",
		data: "preserved",
		credentials: "revoked",
	},
	supportsExport: false,
	supportsRotation: false,
} as const;

const MUST_ALWAYS_APPLY = [
	"claim.callback-is-not-ownership",
	"claim.documented-contract",
	"claim.independent-verification",
	"claim.obligations-gate-completion",
	"claim.pre-claim-credential-revoked",
	"claim.verification",
	"credential.rotation",
	"lifecycle.cleanup",
	"conformance.suite",
	"bootstrap.official-contract",
	"bootstrap.advertised-class-holds",
	"bootstrap.consent-before-effect",
	"bootstrap.resource-allowlist-fail-closed",
	"binding.round-trip",
	"binding.endpoints-non-secret",
	"binding.credentials-are-refs",
	"binding.expiry-behaves-as-declared",
	"portability.standard-binding",
	"toString",
	"__proto__",
	"claim.something-new",
];

function refusalOf<T>(input: T): SelectionCandidateError {
	try {
		parseSelectionCandidate(input);
	} catch (error) {
		if (error instanceof SelectionCandidateError) return error;
		throw error;
	}
	throw new Error("expected the candidate to be refused");
}

const excusing = (
	checks: Readonly<Record<string, string>>,
	patch: JsonObject = {},
) => ({
	...STATIC_SITE,
	...patch,
	inapplicableChecks: checks,
});

describe("checks that cannot apply to a product", () => {
	it("accepts every excusable check on a product where none applies", () => {
		const parsed = parseSelectionCandidate(excusing(INAPPLICABLE_CHECKS));
		expect(parsed.inapplicableChecks).toStrictEqual(INAPPLICABLE_CHECKS);
	});

	it.each(MUST_ALWAYS_APPLY)("never excuses %s", (check) => {
		for (const reason of INAPPLICABLE_CHECK_REASONS) {
			expect(inapplicableCheckRefusal(STATIC_SITE, check, reason)).toContain(
				"applies to every product",
			);
		}
	});

	it("admits exactly one reason for each check", () => {
		for (const [check, admitted] of Object.entries(INAPPLICABLE_CHECKS)) {
			for (const reason of [...INAPPLICABLE_CHECK_REASONS, "because"]) {
				const refusal = inapplicableCheckRefusal(STATIC_SITE, check, reason);
				if (reason === admitted) expect(refusal).toBeUndefined();
				else expect(refusal).toContain(`can only be excused by ${admitted}`);
			}
		}
	});

	const contradictions: readonly (readonly [string, JsonObject])[] = [
		["no-export-path", { supportsExport: true }],
		["no-export-path", { migrationProfiles: ["migration.site-copy/v1"] }],
		["no-credential-survives-claim", { supportsRotation: true }],
		...(["rotated", "reauthorized", "retained", "unknown"] as const).map(
			(credentials) =>
				[
					"no-credential-survives-claim",
					{ continuity: { ...STATIC_SITE.continuity, credentials } },
				] as const,
		),
		...(["proof-of-work", "agent-self-registration", undefined] as const).map(
			(bootstrap) =>
				[
					"no-proof-of-work",
					{
						structuredCapabilities: {
							...STATIC_SITE.structuredCapabilities,
							...(bootstrap === undefined
								? { bootstrap: false }
								: { bootstrap }),
						},
					},
				] as const,
		),
		...(["provider-reported", "cli-local-clock"] as const).map(
			(expirySource) =>
				[
					"expiry-documented-by-provider",
					{
						structuredCapabilities: {
							...STATIC_SITE.structuredCapabilities,
							expirySource,
						},
					},
				] as const,
		),
		...([0, -1, "1"] as const).map(
			(claimDeadlineHours) =>
				[
					"expiry-documented-by-provider",
					{
						structuredCapabilities: {
							...STATIC_SITE.structuredCapabilities,
							claimDeadlineHours,
						},
					},
				] as const,
		),
	];
	it.each(contradictions)(
		"refuses %s when the product says otherwise: %j",
		(reason, patch) => {
			for (const [check, admitted] of Object.entries(INAPPLICABLE_CHECKS)) {
				if (admitted !== reason) continue;
				const error = refusalOf(excusing({ [check]: reason }, patch));
				expect(error.path).toBe(`inapplicableChecks.${check}`);
				expect(error.message).toContain(`cannot be excused by ${reason}`);
			}
		},
	);

	it("refuses an empty, null or undefined list", () => {
		expect(refusalOf(excusing({})).message).toContain(
			"must be absent rather than empty",
		);
		for (const inapplicableChecks of [null, undefined, []]) {
			expect(refusalOf({ ...STATIC_SITE, inapplicableChecks }).path).toBe(
				"inapplicableChecks",
			);
		}
	});
});

describe("the wire record", () => {
	it("round-trips the excused checks in one canonical order", () => {
		const reversed = Object.fromEntries(
			Object.entries(INAPPLICABLE_CHECKS).reverse(),
		);
		const parsed = parseSelectionCandidate(excusing(reversed));
		const bytes = canonicalSelectionCandidateJson(parsed);
		expect(bytes).toBe(
			canonicalSelectionCandidateJson(
				parseSelectionCandidate(excusing(INAPPLICABLE_CHECKS)),
			),
		);
		expect(
			canonicalSelectionCandidateJson(
				fromSelectionCandidateRecord(JSON.parse(bytes)),
			),
		).toBe(bytes);
	});

	it("leaves the bytes of a product with no excused check unchanged", () => {
		expect(canonicalSelectionCandidateJson(BASE_CANDIDATE)).not.toContain(
			"inapplicable_checks",
		);
	});

	it("refuses a decoded record that excuses a check its facts contradict", () => {
		const record = toSelectionCandidateRecord(
			parseSelectionCandidate(excusing(INAPPLICABLE_CHECKS)),
		);
		expect(() =>
			fromSelectionCandidateRecord({ ...record, supports_export: true }),
		).toThrow(SelectionCandidateError);
	});
});
