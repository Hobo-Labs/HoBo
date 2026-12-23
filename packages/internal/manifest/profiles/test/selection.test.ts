/**
 * Every case is a line in `selection.cases.jsonl`.
 *
 * Two shorthands keep the data readable: a candidate is a patch over one base
 * candidate, and `profiles` expands a profile id into the full conformance
 * claim. The suite this replaced restated that five-field claim eight times to
 * change one field of it.
 */

import { assertTotalOrder, fc } from "@hobo/core/order-laws";
import { describeConcern } from "@hobo/testing-contract-harness";
import { describe, expect, it } from "vitest";
import pact from "../contracts/pacts/catalog-selection.pact.json" with {
	type: "json",
};
import {
	type CapabilityRequirementInput,
	createCapabilityProfileRegistry,
	DEFAULT_TRUST_POLICY,
	parseCapabilityRequirement,
	type SelectionCandidate,
	STANDARD_CAPABILITY_PROFILES,
	selectCapabilityImplementation,
	type TrustPolicy,
} from "../src/index.js";
import { compareSelectionCandidates } from "../src/selection.js";

const registry = createCapabilityProfileRegistry(STANDARD_CAPABILITY_PROFILES);
const NOW = Date.UTC(2026, 7, 8);
const FRESH = NOW + 20 * 24 * 60 * 60 * 1000;

const POSTGRES = { requiredProfiles: [{ profileId: "data.postgres/v1" }] };

const BASE: SelectionCandidate = {
	definitionId: "test.definition/v1",
	providerId: "test",
	implementsProfiles: [
		{
			profileId: "data.postgres/v1",
			versionRange: ">=1",
			realization: "native",
			conformanceRef: "conformance.data.postgres/v1",
			conformance: "pass",
		},
	],
	runtimeModels: ["paas"],
	structuredCapabilities: {},
	producesBindingProfiles: ["binding.postgresql/v1"],
	migrationProfiles: ["migration.postgres.pg-dump/v1"],
	providerClass: "verified-emerging",
	evidenceExpiresAtMs: FRESH,
	evidenceSignatureValid: true,
	creatorAuthorityAfterClaim: "rotatable",
	claimAtomicity: "single-resource",
	claimActionCount: 1,
	continuity: {
		endpoint: "preserved",
		data: "preserved",
		credentials: "rotated",
	},
	supportsExport: true,
	supportsRotation: true,
	supportsRevocation: true,
	sponsorExposureMinorUnits: 0,
	hasRegisteredDriver: true,
	secretCustodyAvailable: true,
};

/** A profile id, optionally with the one field the case is actually varying. */
type ProfileShorthand =
	| string
	| {
			readonly id: string;
			readonly realization?: string;
			readonly conformance?: string;
	  };

interface CandidatePatch extends Partial<SelectionCandidate> {
	readonly profiles?: readonly ProfileShorthand[];
	/** Present so a case can say "this field is absent", which a patch cannot. */
	readonly absent?: readonly string[];
}

function toCandidate(patch: CandidatePatch): SelectionCandidate {
	const { profiles, absent, ...rest } = patch;
	// SAFETY: the patch starts from a complete candidate and only overrides known fields.
	const draft = { ...BASE, ...rest } as SelectionCandidate;
	if (profiles)
		draft.implementsProfiles = profiles.map((entry) => {
			const spec = Object(entry) === entry ? entry : { id: String(entry) };
			return {
				profileId: spec.id,
				versionRange: ">=1",
				realization: spec.realization ?? "native",
				conformanceRef: `conformance.${spec.id}`,
				conformance: spec.conformance ?? "pass",
			};
		});
	for (const key of absent ?? []) delete draft[key];
	return draft;
}

interface Ask {
	readonly candidates: readonly CandidatePatch[];
	/** Merged over the default policy: only the field under test needs naming. */
	readonly policy?: Partial<TrustPolicy>;
	readonly requirement?: CapabilityRequirementInput;
	readonly consumableBindingProfiles?: readonly string[];
	/** Run the same candidates in reverse, to prove order does not decide. */
	readonly reversed?: boolean;
}

function run(ask: Ask) {
	const candidates = ask.candidates.map(toCandidate);
	const selectionInput = {
		requirement: parseCapabilityRequirement(ask.requirement ?? POSTGRES),
		registry,
		candidates: ask.reversed ? [...candidates].reverse() : candidates,
		policy: { ...DEFAULT_TRUST_POLICY, ...ask.policy },
		nowMs: NOW,
	};
	if (ask.consumableBindingProfiles) {
		return selectCapabilityImplementation({
			...selectionInput,
			consumableBindingProfiles: ask.consumableBindingProfiles,
		});
	}
	return selectCapabilityImplementation(selectionInput);
}

const projection = (ask: Ask) => {
	const result = run(ask);
	return {
		winner: result.winner?.definitionId ?? null,
		rejections: result.rejections.map((rejection) => rejection.code),
		ranked: result.ranked.map((entry) => entry.definitionId),
	};
};

const CATALOG: readonly CandidatePatch[] = [
	{ definitionId: "neon.claimable-postgres/v1" },
	{ definitionId: "cloudflare.temporary-d1/v1", profiles: ["data.sqlite/v1"] },
	{ definitionId: "neon.stale/v1", evidenceExpiresAtMs: NOW - 1 },
];

describe("catalog-selection pact against the capability selection", () => {
	it.each(pact.interactions)("$description", ({ request, response }) => {
		const { restrictToDefinitions, ...requirement } = request.body;
		const candidates = CATALOG.filter(
			({ definitionId }) =>
				definitionId !== undefined &&
				(restrictToDefinitions?.includes(definitionId) ?? true),
		);
		const result = run({ candidates, requirement });
		expect(result).toMatchObject(response.body);
		expect(result.winner !== undefined).toBe(response.status === 200);
	});
});

describeConcern("capability selection", {
	cases: `${import.meta.dirname}/selection.cases.jsonl`,
	subject: () => ({
		select: projection,
		/** Reordering must change neither the ranking nor the rejection evidence. */
		isOrderIndependent: (ask: Ask) =>
			JSON.stringify(projection({ ...ask, reversed: false })) ===
			JSON.stringify(projection({ ...ask, reversed: true })),
		/** Parsing is a gate of its own: a bad requirement must not reach selection. */
		parseRequirement: (input: CapabilityRequirementInput) =>
			JSON.stringify(parseCapabilityRequirement(input)),
	}),
});

describe("an expired candidate", () => {
	it("is refused with its expiry and what to do about it", () => {
		const [rejection] = run({
			candidates: [{ evidenceExpiresAtMs: NOW - 1 }],
		}).rejections;
		expect(rejection?.code).toBe("EVIDENCE_STALE");
		expect(rejection?.detail).toContain(
			"trust evidence expired at 2026-08-07T23:59:59.999Z",
		);
		expect(rejection?.detail).toContain(
			"Choose a product with current evidence",
		);
		expect(rejection?.detail).toContain("records the date they read them");
	});
});

describe("compareSelectionCandidates", () => {
	it("is a total order on the ranked fields and definitionId", () => {
		const day = 24 * 60 * 60 * 1000;
		const candidate = fc
			.tuple(
				fc.constantFrom(undefined, NOW, NOW + day / 2, FRESH, NOW - day),
				fc.constantFrom("rotatable" as const, "retained" as const),
				fc.constantFrom(
					"single-resource" as const,
					"best-effort-saga" as const,
				),
				fc.constantFrom(0, 1, 2),
				fc.constantFrom("preserved" as const, "migrated" as const),
				fc.constantFrom("rotated" as const, "retained" as const),
				fc.boolean(),
				fc.constantFrom(0, 50),
				fc.constantFrom("established" as const, "experimental" as const),
				fc.constantFrom("a/v1", "B/v1", "b/v1"),
			)
			.map(
				([
					evidenceExpiresAtMs,
					creatorAuthorityAfterClaim,
					claimAtomicity,
					claimActionCount,
					endpoint,
					credentials,
					supportsExport,
					sponsorExposureMinorUnits,
					providerClass,
					definitionId,
				]): SelectionCandidate => ({
					...BASE,
					evidenceExpiresAtMs,
					creatorAuthorityAfterClaim,
					claimAtomicity,
					claimActionCount,
					continuity: { endpoint, data: endpoint, credentials },
					supportsExport,
					sponsorExposureMinorUnits,
					providerClass,
					definitionId,
				}),
			);
		const freshnessDays = (value: SelectionCandidate) =>
			Math.floor(((value.evidenceExpiresAtMs ?? NOW) - NOW) / day);
		assertTotalOrder(
			(left, right) => compareSelectionCandidates(left, right, NOW),
			candidate,
			{
				equals: (left, right) =>
					freshnessDays(left) === freshnessDays(right) &&
					left.creatorAuthorityAfterClaim ===
						right.creatorAuthorityAfterClaim &&
					left.claimAtomicity === right.claimAtomicity &&
					left.claimActionCount === right.claimActionCount &&
					left.continuity.endpoint === right.continuity.endpoint &&
					left.continuity.credentials === right.continuity.credentials &&
					left.supportsExport === right.supportsExport &&
					left.sponsorExposureMinorUnits === right.sponsorExposureMinorUnits &&
					left.providerClass === right.providerClass &&
					left.definitionId === right.definitionId,
			},
		);
	});
});
