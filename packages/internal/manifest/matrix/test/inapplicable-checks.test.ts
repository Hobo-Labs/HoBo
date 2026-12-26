import {
	computeEvidenceDigest,
	parseTrustEvidence,
	type TrustEvidence,
} from "@hobo/manifest-trust";
import { describe, expect, it } from "vitest";

import {
	generateCapabilityMatrix,
	type RegisteredDefinition,
} from "../src/index.js";
import { matrixInput, NEON, TRUST_EVIDENCE } from "./fixtures.js";

type InapplicableChecks = NonNullable<TrustEvidence["inapplicableChecks"]>;

const EXPORT: InapplicableChecks = {
	"portability.export-profile": "no-export-path",
};

const semantics = NEON.semantics;
if (semantics === undefined) throw new Error("fixture has no semantics");

const without = (inapplicableChecks?: InapplicableChecks) => ({
	...NEON,
	semantics: {
		...semantics,
		supportsExport: false,
		...(inapplicableChecks !== undefined ? { inapplicableChecks } : undefined),
	},
});

function candidateFor(definition: RegisteredDefinition) {
	const record = TRUST_EVIDENCE.get(semantics?.trustEvidenceRef ?? "");
	if (record === undefined) throw new Error("fixture has no evidence");
	const draft = { ...record, inapplicableChecks: EXPORT };
	const evidence = parseTrustEvidence({
		...draft,
		evidenceDigest: computeEvidenceDigest(draft),
	});
	return generateCapabilityMatrix(
		matrixInput({
			definitions: [definition],
			trustEvidence: new Map([[semantics?.trustEvidenceRef ?? "", evidence]]),
		}),
	)
		.cells.flatMap((cell) => cell.candidates)
		.find(({ definitionId }) => definitionId === NEON.id);
}

describe("evidence that records a check as inapplicable", () => {
	it("counts when the registered definition says the same", () => {
		expect(candidateFor(without(EXPORT))?.available).toBe(true);
	});

	it("does not count when the definition says nothing about it", () => {
		const candidate = candidateFor(without());
		expect(candidate?.available).toBe(false);
		expect(candidate?.unavailability.map(({ code }) => code)).toContain(
			"trust-gate-failed",
		);
	});

	it("does not count when the product can in fact export", () => {
		expect(
			candidateFor({
				...NEON,
				semantics: { ...semantics, inapplicableChecks: EXPORT },
			})?.available,
		).toBe(false);
	});
});
