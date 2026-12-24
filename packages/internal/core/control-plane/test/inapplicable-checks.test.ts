import {
	INAPPLICABLE_CHECKS,
	type InapplicableChecks,
} from "@hobo/manifest-request";
import { describe, expect, it } from "vitest";
import {
	type ResourceDefinitionSemantics,
	toSelectionCandidate,
} from "../src/index.js";

import { definition, semantics } from "./support/profile-definition.js";

const site = (overrides: Partial<ResourceDefinitionSemantics> = {}) =>
	definition(
		"example.static-site/v1",
		"example",
		semantics({
			productId: "example.static-site",
			implementsProfiles: [
				{
					profileId: "web.static/v1",
					versionRange: ">=1",
					realization: "native",
					conformanceRef: "conformance.static/v1",
					conformance: "pass",
				},
			],
			structuredCapabilities: {
				bootstrap: "anonymous-claimable",
				expirySource: "documented-window",
				claimDeadlineHours: 1,
			},
			migrationProfiles: [],
			continuity: {
				endpoint: "preserved",
				data: "preserved",
				credentials: "revoked",
			},
			supportsExport: false,
			supportsRotation: false,
			...overrides,
		}),
	);

describe("a product definition that says which checks cannot apply", () => {
	it("hands them to selection and to the trust gate", () => {
		expect(
			toSelectionCandidate(site({ inapplicableChecks: INAPPLICABLE_CHECKS }))
				?.inapplicableChecks,
		).toEqual(INAPPLICABLE_CHECKS);
	});

	it("adds nothing to a product that excuses no check", () => {
		expect(toSelectionCandidate(site())).not.toHaveProperty(
			"inapplicableChecks",
		);
	});

	it("is refused when the product's own facts say a check applies", () => {
		for (const facts of [
			{ supportsExport: true },
			{ supportsRotation: true },
			{ migrationProfiles: ["migration.site-copy/v1"] },
		]) {
			expect(() =>
				site({ ...facts, inapplicableChecks: INAPPLICABLE_CHECKS }),
			).toThrow("cannot be excused by");
		}
	});

	it("is refused when it excuses a claim, cleanup or ownership check", () => {
		for (const check of [
			"claim.verification",
			"claim.independent-verification",
			"claim.pre-claim-credential-revoked",
			"lifecycle.cleanup",
		]) {
			expect(() =>
				site({
					inapplicableChecks: {
						[check]: "no-export-path",
					} as InapplicableChecks,
				}),
			).toThrow(`check ${check} applies to every product`);
		}
	});

	it("is refused when the list is empty", () => {
		expect(() => site({ inapplicableChecks: {} })).toThrow(
			"must be absent rather than empty",
		);
	});
});
