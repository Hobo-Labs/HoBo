import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import fc from "fast-check";
import {
	HOSTED_LIST_PRICES,
	RUNNER_FINANCIAL_MODELS,
} from "#hobo/ci-runner-catalog/runner-financial-catalog";
import { cueBinary } from "../ci/dependency-advisories.mts";
import {
	guestsWithoutCalls,
	npmReading,
	type Observations,
	providerSources,
	type RunnerPrice,
	readObservations,
	readRecordedCalls,
	sourceFindings,
	undocumentedCalls,
	unofferedSources,
	unrecordedDates,
	unrecordedPrices,
} from "../ci/evidence-observations.mts";
import {
	citedSources,
	type DatedEvidence,
	datedEvidence,
	evidenceVerdict,
	WARNING_DAYS,
} from "../ci/provider-evidence.mts";

const observations = readObservations(cueBinary(process.env));
const NOW = Date.parse("2026-12-23T12:00:00Z");
const DAY_MS = 86_400_000;
const DIRECTORY = "packages/internal/providers/cloud/example";
const RUNNER_CATALOG = "packages/internal/providers/ci/runner-catalog";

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

const NEON = "packages/internal/providers/data/neon";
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

	it("keeps reading a recorded page the package names before its product is offered", async () => {
		const observed = recorded("2026-08-08");
		const naming = (text: string) =>
			unofferedSources({ [`${DIRECTORY}/src/forms.ts`]: text }, observed, []);
		const named = naming(`url: "${url}"`);
		assert.deepEqual(named, [
			{ directory: DIRECTORY, url, checkedAt: "2026-08-08" },
		]);
		const [moved] = await sourceFindings(named, observed, answering(404));
		assert.equal(moved?.kind, "changed");
		assert.deepEqual(naming("url: undefined"), []);
		assert.deepEqual(
			unofferedSources(
				{ [`${DIRECTORY}/src/forms.ts`]: `url: "${url}"` },
				observed,
				named,
			),
			[],
		);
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

	it("rejects a dated product in a package that records nothing", () => {
		const file = `${DIRECTORY}/src/definition.ts`;
		const checked = 'export const EXAMPLE_CHECKED_AT = "2026-12-25";\n';
		const recordsNothing = (text: string) =>
			unrecordedDates({ [file]: text }, {});
		assert.deepEqual(
			recordsNothing(
				`${checked}const expires = providerEvidenceExpiresAtMs(EXAMPLE_CHECKED_AT);`,
			),
			[`${file}: nothing records what a source said on 2026-12-25`],
		);
		assert.deepEqual(recordsNothing(checked), []);
	});

	it("records what a source said on every date the provider packages carry", () => {
		assert.deepEqual(unrecordedDates(providerSources(), observations), []);
	});
});

describe("the observations behind the runner prices", () => {
	const boat = "https://docs.boat.dev/pricing.md";
	const agent37 = "https://www.agent37.com/docs/agents-api/vm-instances.md";
	const recorded = {
		[boat]: { checkedAt: "2026-11-09", usdPerMinute: { boat: 0.036 / 60 } },
		[agent37]: {
			checkedAt: "2026-11-09",
			usdPerMinute: { "agent37-vm-4vcpu": 22.54 / 43_200 },
		},
	};
	const observedAt = "2026-11-09T00:00:00Z";
	const before: readonly RunnerPrice[] = [
		{ id: "boat", source: boat, observedAt, usdPerMinute: "0.0006" },
		{
			id: "agent37-vm-4vcpu",
			source: agent37,
			observedAt,
			usdPerMinute: "0.000522",
		},
	];
	const changing = (id: string, change: Partial<RunnerPrice>) =>
		unrecordedPrices(
			before.map((price) =>
				price.id === id ? { ...price, ...change } : price,
			),
			recorded,
		);

	it("reject the prices #7709 changed under unchanged records", () => {
		assert.deepEqual(unrecordedPrices(before, recorded), []);
		assert.deepEqual(
			changing("boat", {
				source: "https://docs.boat.dev/ci.md",
				usdPerMinute: "0.0035",
			}),
			[
				"boat: nothing records its price at https://docs.boat.dev/ci.md",
				`boat: no runner has this price at ${boat}; delete it`,
			],
		);
		assert.match(
			changing("agent37-vm-4vcpu", { usdPerMinute: "0.000521" }).join(),
			/^agent37-vm-4vcpu: the catalog says \$0\.000521 a minute, but \$0\.00052\d+ was recorded at/u,
		);
	});

	it("reject a price dated after its record", () => {
		assert.deepEqual(changing("boat", { observedAt: "2026-11-10T00:00:00Z" }), [
			`boat: nothing records what ${boat} said on 2026-11-10`,
		]);
	});

	it("cover every runner price the catalog carries", () => {
		const prices: RunnerPrice[] = [
			...RUNNER_FINANCIAL_MODELS.map(({ id, usdPerMinute, evidence }) => ({
				id,
				usdPerMinute,
				source: evidence.source,
				observedAt: evidence.observedAt,
			})),
			...[...HOSTED_LIST_PRICES.values()].flatMap((list) =>
				list.kind === "priced"
					? list.rates.map(({ label, usdPerMinute }) => ({
							id: label,
							usdPerMinute,
							source: list.source,
							observedAt: list.observedAt,
						}))
					: [],
			),
		];
		assert.ok(prices.length > RUNNER_FINANCIAL_MODELS.length);
		assert.deepEqual(
			unrecordedPrices(prices, observations[RUNNER_CATALOG] ?? {}),
			[],
		);
	});
});

describe("the endpoints the guest providers call", () => {
	const calls = readRecordedCalls(cueBinary(process.env));

	it("are each quoted from a page the package cites", () => {
		assert.deepEqual(undocumentedCalls(calls, observations), []);
	});

	it("are recorded for every package that offers a product without an account", () => {
		assert.deepEqual(guestsWithoutCalls(providerSources(), calls), []);
		assert.deepEqual(
			guestsWithoutCalls(providerSources(), {})
				.map((line) => line.split(":")[0])
				.sort(),
			Object.keys(calls).sort(),
		);
	});

	it("may be left out only when each product needs the owner's account", () => {
		const offering = (...bootstraps: string[]) => ({
			[`${DIRECTORY}/src/definition.ts`]: [
				"providerEvidenceExpiresAtMs(CHECKED_AT)",
				...bootstraps.map((bootstrap) => `bootstrap: "${bootstrap}",`),
			].join("\n"),
		});
		const missing = [
			`${DIRECTORY}: recordedCalls names no contract with a call`,
		];
		assert.deepEqual(
			guestsWithoutCalls(offering("operator-credential"), {}),
			[],
		);
		assert.deepEqual(
			guestsWithoutCalls(
				offering("operator-credential", "anonymous-claimable"),
				{},
			),
			missing,
		);
		assert.deepEqual(guestsWithoutCalls(offering(), {}), missing);
		assert.deepEqual(
			guestsWithoutCalls(offering(), { [DIRECTORY]: [] }),
			missing,
		);
	});

	it("are rejected when no page documents them, as neon.new's was", () => {
		assert.deepEqual(
			undocumentedCalls(
				{ [NEON]: [{ method: "POST", path: "/api/v1/database" }] },
				observations,
			),
			[
				`${NEON}: no cited page is recorded as documenting POST /api/v1/database`,
			],
		);
	});

	it("are all rejected once no quote names a path or command", () => {
		const silent = Object.fromEntries(
			Object.keys(calls).map((directory) => [
				directory,
				{
					"https://example.test/docs": {
						checkedAt: "2026-12-26",
						quotes: ["The page describes another product"],
					},
				},
			]),
		);
		const rejected = undocumentedCalls(calls, silent);
		for (const directory of Object.keys(calls))
			assert.ok(rejected.some((line) => line.startsWith(directory)));
	});
});
