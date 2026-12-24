import type { SelectionCandidate } from "@hobo/manifest-profiles";
import {
	computeEvidenceDigest,
	type DocumentedLifetime,
	parseTrustEvidence,
	type TrustEvidence,
} from "@hobo/manifest-trust";
import { describe, expect, it } from "vitest";
import {
	assertOfferIsSecretFree,
	buildDeploymentOffer,
	compileRecipe,
} from "../src/index.js";
import { findStandardRecipe } from "./catalog.js";
import {
	CATALOG,
	CATALOG_DIGEST,
	compileInputFor,
	EVIDENCE,
	NOW,
	PROFILE_REGISTRY_DIGEST,
	requestForRecipe,
	SIGNER,
} from "./fixtures.js";

type InapplicableChecks = NonNullable<SelectionCandidate["inapplicableChecks"]>;

const PRODUCT = "netlify.anonymous-static-site/v1";
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const READ_ON = new Date(NOW - 5 * DAY).toISOString().slice(0, 10);
const SOURCE = {
	url: "https://docs.example.invalid/anonymous?lang=en#limits",
	checkedAt: READ_ON,
};
const EXCUSES: InapplicableChecks = {
	"bootstrap.provider-reported-expiry": "expiry-documented-by-provider",
};
const LIFETIME: DocumentedLifetime = {
	source: "provider-documentation",
	...SOURCE,
	windowMs: HOUR,
	createdAtMs: NOW - DAY,
	lastSeenAtMs: NOW - DAY + 50 * 60_000,
	goneAtMs: NOW - DAY + 62 * 60_000,
};

function required<T>(value: T | undefined, what: string): T {
	if (value === undefined) throw new Error(`missing fixture ${what}`);
	return value;
}

const recipe = required(
	findStandardRecipe("recipe.netlify.claimable-generated-report/v1"),
	"recipe",
);

function evidence(): readonly TrustEvidence[] {
	return EVIDENCE.map((record) => {
		if (record.productDefinitionId !== PRODUCT) return record;
		const draft = {
			...record,
			inapplicableChecks: EXCUSES,
			documentedLifetime: LIFETIME,
			sourceRefs: [SOURCE],
		};
		return parseTrustEvidence({
			...draft,
			evidenceDigest: computeEvidenceDigest(draft),
		});
	});
}

const catalog = (
	inapplicableChecks?: InapplicableChecks,
): readonly SelectionCandidate[] =>
	CATALOG.map((candidate) =>
		candidate.definitionId === PRODUCT
			? {
					...candidate,
					structuredCapabilities: {
						bootstrap: "anonymous-claimable",
						expirySource: "documented-window",
						claimDeadlineHours: 1,
					},
					...(inapplicableChecks !== undefined
						? { inapplicableChecks }
						: undefined),
				}
			: candidate,
	);

describe("an expiry only the provider's documentation states", () => {
	it("is shown to the owner in the offer, with its source", () => {
		const compilation = compileRecipe(
			compileInputFor(recipe, {
				catalog: catalog(EXCUSES),
				evidence: evidence(),
			}),
		);
		if (!compilation.ok) throw new Error(JSON.stringify(compilation));
		const offer = buildDeploymentOffer({
			compilation,
			recipe,
			request: requestForRecipe(recipe),
			catalogDigest: CATALOG_DIGEST,
			profileRegistryDigest: PROFILE_REGISTRY_DIGEST,
			issuedAtMs: NOW,
			signer: SIGNER,
		});
		assertOfferIsSecretFree(offer);
		expect(offer.degradationNotices).toEqual([
			{
				kind: "expiry.documented-by-provider",
				placementId: expect.any(String),
				detail: `the time limit comes from the provider's documentation, not from its response: docs.example.invalid/anonymous, read on ${READ_ON}, says an unclaimed resource is removed after 60 minutes. HoBo's test run found it gone 62 minutes after creation`,
			},
		]);
	});

	it("is refused when the product definition does not say so", () => {
		const compilation = compileRecipe(
			compileInputFor(recipe, { catalog: catalog(), evidence: evidence() }),
		);
		expect(compilation.ok).toBe(false);
		expect(compilation.rejections.map(({ detail }) => detail)).toEqual([
			expect.stringContaining("but the product definition says it applies"),
		]);
	});

	it("is refused when the definition says so and the evidence does not", () => {
		const compilation = compileRecipe(
			compileInputFor(recipe, { catalog: catalog(EXCUSES) }),
		);
		expect(compilation.ok).toBe(false);
		expect(compilation.rejections.map(({ detail }) => detail)).toEqual([
			expect.stringContaining("but the evidence does not record that"),
		]);
	});
});
