import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import fc from "fast-check";
import {
	type DatedEvidence,
	datedEvidence,
	evidenceVerdict,
	WARNING_DAYS,
} from "../ci/provider-evidence.mts";

const NOW = Date.parse("2026-12-23T12:00:00Z");
const DAY_MS = 86_400_000;
const DIRECTORY = "packages/internal/providers/cloud/example";

function dated(id: string, expiresAtMs: number): DatedEvidence {
	return {
		id,
		directory: DIRECTORY,
		expiresAtMs,
		sources: [`https://example.test/${id}`],
	};
}

describe("the evidence a provider package publishes", () => {
	it("reads a definition once, with the pages it names", () => {
		const semantics = {
			evidenceExpiresAtMs: NOW,
			evidenceSignatureValid: true,
			sourceEvidenceRefs: ["https://example.test/docs"],
		};
		const candidate = {
			definitionId: "example.site/v1",
			evidenceExpiresAtMs: NOW,
			evidenceSignatureValid: true,
		};
		assert.deepEqual(
			datedEvidence(DIRECTORY, {
				DEFINITIONS: [{ id: "example.site/v1", semantics }],
				CANDIDATES: [candidate],
				OTHER_SOURCES: [
					{ url: "https://example.test/other", checkedAt: "2026-08-08" },
				],
			}),
			[
				{
					id: "example.site/v1",
					directory: DIRECTORY,
					expiresAtMs: NOW,
					sources: ["https://example.test/docs"],
				},
			],
		);
	});

	it("falls back to the pages the package cites when a definition names none", () => {
		const [entry] = datedEvidence(DIRECTORY, {
			CANDIDATE: {
				definitionId: "example.database/v1",
				evidenceExpiresAtMs: NOW,
				evidenceSignatureValid: true,
			},
			SOURCES: [
				{ url: "https://example.test/a", checkedAt: "2026-08-08" },
				{ url: "https://example.test/b", checkedOn: "2026-08-08" },
				{ url: "https://example.test/uncited" },
			],
		});
		assert.deepEqual(entry?.sources, [
			"https://example.test/a",
			"https://example.test/b",
		]);
	});

	it("reads runner prices from lists and maps", () => {
		const validUntil = "2027-02-09T00:00:00Z";
		const found = datedEvidence(DIRECTORY, {
			MODELS: [
				{
					id: "example-4vcpu",
					evidence: { source: "https://example.test/pricing", validUntil },
				},
			],
			LIST_PRICES: new Map([
				[
					"example",
					{
						provider: "example",
						source: "https://example.test/pricing",
						validUntil,
					},
				],
			]),
		});
		assert.deepEqual(
			found.map(({ id, expiresAtMs }) => [id, expiresAtMs]),
			[
				["example-4vcpu", Date.parse(validUntil)],
				["example", Date.parse(validUntil)],
			],
		);
	});

	it("leaves out a definition that is unsigned or has no expiry", () => {
		assert.deepEqual(
			datedEvidence(DIRECTORY, {
				UNSIGNED: {
					definitionId: "example.unsigned/v1",
					evidenceExpiresAtMs: NOW,
					evidenceSignatureValid: false,
				},
				UNDATED: {
					definitionId: "example.undated/v1",
					evidenceSignatureValid: true,
				},
			}),
			[],
		);
	});

	it("refuses an expiry that is not a date", () => {
		assert.throws(
			() =>
				datedEvidence(DIRECTORY, {
					PRICE: { provider: "example", validUntil: "soon" },
				}),
			/example has an expiry that is not a date/u,
		);
	});
});

describe("the evidence signal", () => {
	it("breaches exactly when something has at most the warning period left", () => {
		fc.assert(
			fc.property(
				fc.array(fc.integer({ min: -90, max: 90 }), {
					minLength: 1,
					maxLength: 8,
				}),
				(daysLeft) => {
					const verdict = evidenceVerdict(
						daysLeft.map((days, index) =>
							dated(`example.${index}/v1`, NOW + days * DAY_MS),
						),
						NOW,
					);
					assert.equal(
						verdict.state,
						Math.min(...daysLeft) <= WARNING_DAYS ? "breach" : "clear",
					);
				},
			),
		);
	});

	it("counts what expired apart from what is about to, soonest first", () => {
		const verdict = evidenceVerdict(
			[
				dated("later", NOW + (WARNING_DAYS + 1) * DAY_MS),
				dated("soon", NOW + 10 * DAY_MS),
				dated("now", NOW),
			],
			NOW,
		);
		assert.equal(
			verdict.summary,
			`provider evidence: 1 expired, 1 expiring within ${WARNING_DAYS} days`,
		);
		assert.match(
			verdict.evidence[0] ?? "",
			/^\*\*expired\*\* 2026-12-23: `now` in `[^`]+`\. Read https:\/\/example\.test\/now$/u,
		);
		assert.match(
			verdict.evidence[1] ?? "",
			/^10 days left, 2027-01-02: `soon`/u,
		);
		assert.equal(verdict.evidence.length, 3);
	});

	it("is not clear when no package publishes a date", () => {
		assert.throws(() => evidenceVerdict([], NOW), /no provider package/u);
	});

	it("runs on the schedule and on dispatch, after the packages are built", () => {
		const workflow = readFileSync(
			new URL("../../.github/workflows/ci-health.yml", import.meta.url),
			"utf8",
		);
		const [, job = ""] = workflow.split(/^ {2}provider-evidence:\n/mu);
		assert.match(
			job,
			/^ {4}if: github\.event_name == 'schedule' \|\| github\.event_name == 'workflow_dispatch'$/mu,
		);
		assert.doesNotMatch(workflow, /^ {2}(pull_request|merge_group):/mu);
		assert.match(
			job,
			/turbo run build --filter='\.\/packages\/internal\/providers\/\*\*'[\s\S]+run: node scripts\/ci\/provider-evidence\.mts$/mu,
		);
	});
});
