import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import fc from "fast-check";
import { cueBinary } from "../ci/dependency-advisories.mts";
import {
	npmReading,
	type Observations,
	providerSources,
	readObservations,
	sourceFindings,
	unrecordedDates,
} from "../ci/evidence-observations.mts";
import {
	citedSources,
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
		checkedAt: "2026-08-08",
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
					checkedAt: "2026-09-24",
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
					evidence: {
						source: "https://example.test/pricing",
						observedAt: "2026-11-09T00:00:00Z",
						validUntil,
					},
				},
			],
			LIST_PRICES: new Map([
				[
					"example",
					{
						provider: "example",
						source: "https://example.test/pricing",
						observedAt: "2026-11-17T00:00:00Z",
						validUntil,
					},
				],
			]),
		});
		assert.deepEqual(
			found.map(({ id, checkedAt, expiresAtMs }) => [
				id,
				checkedAt,
				expiresAtMs,
			]),
			[
				["example-4vcpu", "2026-11-09", Date.parse(validUntil)],
				["example", "2026-11-17", Date.parse(validUntil)],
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
						[],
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
			[],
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
		assert.throws(() => evidenceVerdict([], [], NOW), /no provider package/u);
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
			/turbo run build --filter='\.\/packages\/internal\/providers\/\*\*'[\s\S]+HOBO_CUE_BIN=[\s\S]+run: node scripts\/ci\/provider-evidence\.mts$/mu,
		);
	});
});

const NETLIFY = "packages/internal/providers/cloud/netlify";
const NETLIFY_NPM = "https://registry.npmjs.org/netlify-cli/latest";
const NETLIFY_RELEASES = {
	time: {
		created: "2014-02-18T18:29:10.102Z",
		"27.1.1": "2026-08-07T12:00:00.000Z",
		"27.33.0": "2026-12-21T12:00:00.000Z",
		"28.0.0-rc.1": "2026-12-22T12:00:00.000Z",
	},
};
const observedNetlify = (checkedAt: string, latest: string): Observations => ({
	[NETLIFY]: {
		[NETLIFY_NPM]: { checkedAt, npm: { name: "netlify-cli", latest } },
	},
});

describe("the observations behind the dates", () => {
	const url = "https://example.test/docs";
	const cited = [{ directory: DIRECTORY, url, checkedAt: "2026-08-08" }];
	const recorded = (checkedAt: string): Observations => ({
		[DIRECTORY]: {
			[url]: { checkedAt, quotes: ["claim it within 60 minutes & keep it"] },
		},
	});
	const answering = (status: number, body = "") => {
		let requests = 0;
		return {
			requests: () => requests,
			fetch: () => {
				requests += 1;
				return Promise.resolve(new Response(body, { status }));
			},
			wait: () => Promise.resolve(),
		};
	};
	const states = async (
		observations: Observations,
		io: ReturnType<typeof answering>,
	) => {
		const findings = await sourceFindings(cited, observations, io);
		const fresh = dated("fresh", NOW + (WARNING_DAYS + 1) * DAY_MS);
		return [
			...findings.map(({ kind }) => kind),
			evidenceVerdict([fresh], findings, NOW).state,
		];
	};

	it("clears only when the page still says what was recorded", async () => {
		const page = answering(
			200,
			"<style>p{}</style><p>Claim? <b>claim it</b> within\n60 minutes &amp; keep it</p>",
		);
		assert.deepEqual(await states(recorded("2026-08-08"), page), ["clear"]);
		const inScript = answering(
			200,
			"<script>claim it within 60 minutes & keep it</script>",
		);
		assert.deepEqual(await states(recorded("2026-08-08"), inScript), [
			"changed",
			"breach",
		]);
		assert.deepEqual(await states(recorded("2026-08-08"), answering(404)), [
			"changed",
			"breach",
		]);
	});

	it("is unknown, never clear, when a page cannot be read", async () => {
		const refused = answering(403);
		assert.deepEqual(await states(recorded("2026-08-08"), refused), [
			"unread",
			"unknown",
		]);
		assert.equal(refused.requests(), 3);
	});

	it("breaches on a date nothing was recorded for, without asking the page", async () => {
		const page = answering(200);
		assert.deepEqual(await states(recorded("2026-08-07"), page), [
			"unobserved",
			"breach",
		]);
		assert.deepEqual(await states({}, page), ["unobserved", "breach"]);
		assert.equal(page.requests(), 0);
	});

	it("breaches on a record no dated product cites", async () => {
		const [finding] = await sourceFindings([], recorded("2026-08-08"));
		assert.equal(finding?.kind, "unobserved");
	});

	it("refuses a dated product that cites no source", () => {
		assert.throws(
			() => citedSources([{ ...dated("bare", NOW), sources: [] }]),
			/bare is dated but cites no source/u,
		);
	});

	it("reads the netlify date of 25 December as contradicted by npm", () => {
		const reading = (latest: string, checkedAt: string) =>
			npmReading(NETLIFY_RELEASES, { name: "netlify-cli", latest }, checkedAt)
				.kind;
		assert.equal(reading("27.1.1", "2026-08-08"), "holds");
		assert.equal(reading("27.1.1", "2026-12-25"), "changed");
		assert.equal(reading("27.33.0", "2026-12-25"), "holds");
		assert.equal(reading("27.33.0", "2026-12-21"), "holds");
		assert.equal(reading("27.33.0", "2026-12-20"), "changed");
	});

	it("rejects a checked date that moved without its record", () => {
		const sources = {
			[`${NETLIFY}/src/definitions.ts`]:
				'export const NETLIFY_EVIDENCE_CHECKED_AT = "2026-12-25";',
		};
		assert.deepEqual(
			unrecordedDates(sources, observedNetlify("2026-08-08", "27.1.1")),
			[
				`${NETLIFY}/src/definitions.ts: nothing records what a source said on 2026-12-25`,
			],
		);
		assert.deepEqual(
			unrecordedDates(sources, observedNetlify("2026-12-25", "27.33.0")),
			[],
		);
	});

	it("rejects a record from 26 December on that does not say who read the page", (t) => {
		const directory = mkdtempSync(join(tmpdir(), "provider-evidence-"));
		t.after(() => rmSync(directory, { recursive: true }));
		const records = readFileSync(
			new URL("../ci/data-models/provider_evidence.cue", import.meta.url),
			"utf8",
		);
		const reading = (name: string, fields: string) => {
			const file = join(directory, `${name}.cue`);
			writeFileSync(
				file,
				`${records}\nobservations: "${DIRECTORY}": "${url}": {${fields}, quotes: ["claim it within 60 minutes"]}\n`,
			);
			return () => readObservations(cueBinary(process.env), file);
		};
		assert.throws(
			reading("unsigned", 'checkedAt: "2026-12-26"'),
			/readBy: field is required but not present/u,
		);
		assert.throws(
			reading("other", 'checkedAt: "2026-12-26", readBy: "nobody"'),
			/readBy/u,
		);
		assert.doesNotThrow(
			reading("agent", 'checkedAt: "2026-12-26", readBy: "agent"'),
		);
		assert.doesNotThrow(reading("older", 'checkedAt: "2026-12-25"'));
	});

	it("records what a source said on every date the provider packages carry", () => {
		assert.deepEqual(
			unrecordedDates(
				providerSources(),
				readObservations(cueBinary(process.env)),
			),
			[],
		);
	});
});
