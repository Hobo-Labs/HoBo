import { expect, it } from "vitest";
import {
	checkDeploymentRelease,
	type DeploymentRelease,
	evaluateDeploymentRelease,
	parseDeploymentRelease,
	parseReleaseStop,
	type ReleaseRequest,
	type ReleaseStop,
} from "../src/deployment-release.js";

const bundle = `sha256:${"a".repeat(64)}`;
const other = `sha256:${"b".repeat(64)}`;
const proof = "https://example.test/fixture";
const now = Date.parse("2026-01-10T12:00:00Z");

const verified = {
	state: "verified",
	bundle,
	verifiedBy: "fixture reviewer",
	checkedOn: "2026-01-01",
	expiresOn: "2026-01-20",
	proof,
} as const;
const decided = {
	decidedBy: "fixture owner",
	decidedOn: "2026-01-05",
	retestOn: "2026-01-25",
	measured: ["fixture outcome"],
	knownGaps: [],
	proof,
} as const;
const reviewed = {
	reviewedBy: "fixture counsel",
	reviewedOn: "2026-01-02",
	proof,
} as const;
const open: DeploymentRelease = {
	schema: "hobo.deployment-release/v1",
	application: "sample",
	version: 3,
	switch: "on",
	images: ["registry.test/sample"],
	target: { bundle, provider: "cloud-a", modelSignIn: "local" },
	decision: { state: "restricted-pilot", tenants: ["tenant-a"], ...decided },
	legal: { state: "approved", ...reviewed },
	support: {
		state: "staffed",
		accountable: "fixture lead",
		contact: "fixture channel",
		until: "2026-01-15",
	},
	stage: { name: "pilot", accountable: "fixture lead", maxInstalls: 2 },
	evidence: {
		firstUse: verified,
		offline: verified,
		costs: verified,
		backup: verified,
		recovery: verified,
		cleanup: verified,
	},
};
const { target: _target, ...untargeted } = open;
const request: ReleaseRequest = {
	bundle,
	pinned: true,
	providers: ["cloud-a"],
	modelSignIn: "local",
	tenant: "tenant-a",
};

interface Change {
	readonly record?: Partial<DeploymentRelease>;
	readonly request?: Partial<ReleaseRequest>;
	readonly stop?: Pick<ReleaseStop, "cause" | "version">;
	readonly activeInstalls?: number;
	readonly nowMs?: number;
}

function codes(change: Change = {}): string[] {
	const verdict = evaluateDeploymentRelease(
		{
			record: parseDeploymentRelease({ ...open, ...change.record }),
			stop:
				change.stop &&
				parseReleaseStop({
					application: "sample",
					reportedBy: "fixture operator",
					detail: "fixture incident",
					...change.stop,
				}),
			activeInstalls: change.activeInstalls ?? 1,
			nowMs: change.nowMs ?? now,
		},
		{ ...request, ...change.request },
	);
	return verdict.admitted ? [] : verdict.refusals.map(({ code }) => code);
}

const needs = "fixture need";
const evidence = (backup: DeploymentRelease["evidence"]["backup"]) => ({
	record: { evidence: { ...open.evidence, backup } },
});

it("admits a release only while every condition holds", () => {
	expect(codes()).toEqual([]);
	expect(codes({ stop: { cause: "operator", version: 2 } })).toEqual([]);
	expect(
		codes({
			record: {
				evidence: {
					...open.evidence,
					offline: {
						state: "withdrawn",
						withdrawnBy: "fixture owner",
						withdrawnOn: "2026-01-04",
						because: "fixture proof failed",
					},
				},
			},
		}),
	).toEqual([]);
});

it.each<[string, Change]>([
	["stopped", { stop: { cause: "unexpected-charge", version: 3 } }],
	["switched-off", { record: { switch: "off" } }],
	["bundle-mismatch", { request: { bundle: other } }],
	["image-not-pinned", { request: { pinned: false } }],
	["provider-mismatch", { request: { providers: ["cloud-a", "cloud-b"] } }],
	["provider-mismatch", { request: { providers: [] } }],
	["model-sign-in-mismatch", { request: { modelSignIn: undefined } }],
	["decision-pending", { record: { decision: { state: "pending", needs } } }],
	["decision-hold", { record: { decision: { state: "hold", ...decided } } }],
	[
		"decision-expired",
		{
			record: {
				decision: { state: "go", ...decided, retestOn: "2026-01-10" },
			},
		},
	],
	["not-invited", { request: { tenant: "tenant-b" } }],
	["legal-pending", { record: { legal: { state: "pending", needs } } }],
	["legal-declined", { record: { legal: { state: "declined", ...reviewed } } }],
	[
		"support-unavailable",
		{ record: { support: { state: "unavailable", needs } } },
	],
	["support-unavailable", { nowMs: Date.parse("2026-01-15T00:00:00Z") }],
	["evidence-missing", evidence({ state: "missing", needs })],
	["evidence-other-bundle", evidence({ ...verified, bundle: other })],
	["evidence-expired", evidence({ ...verified, expiresOn: "2026-01-10" })],
	["evidence-expired", evidence({ ...verified, checkedOn: "2026-01-11" })],
	["evidence-expired", evidence({ ...verified, checkedOn: "2026-02-30" })],
	[
		"evidence-expired",
		evidence({ ...verified, checkedOn: "2025-12-11", expiresOn: "2027-01-01" }),
	],
	["limit-reached", { activeInstalls: 2 }],
	["limit-reached", { record: { stage: { name: "closed", needs } } }],
])("refuses with only %s", (code, change) => {
	expect(codes(change)).toEqual([code]);
});

it.each([
	["record-missing", undefined],
	["target-missing", parseDeploymentRelease(untargeted)],
])("refuses a release with %s", (code, record) => {
	const verdict = evaluateDeploymentRelease(
		{ record, activeInstalls: 0, nowMs: now },
		request,
	);
	expect(verdict.admitted ? undefined : verdict.refusals[0].code).toBe(code);
});

it("lets only the invited internal install run before its evidence exists", () => {
	const missing = { state: "missing", needs } as const;
	const trial: Change = {
		activeInstalls: 0,
		record: {
			stage: { name: "internal", accountable: "fixture lead", maxInstalls: 1 },
			evidence: { ...open.evidence, firstUse: missing },
		},
	};
	expect(codes(trial)).toEqual([]);
	expect(codes({ ...trial, request: { tenant: "tenant-b" } })).toEqual([
		"not-invited",
	]);
	expect(
		codes({
			...trial,
			record: { ...trial.record, decision: { state: "go", ...decided } },
		}),
	).toEqual(["evidence-missing"]);
	expect(codes({ ...trial, nowMs: Date.parse("2026-01-20") })).toContain(
		"evidence-expired",
	);
});

it("cannot represent an open stage or approval without a person", () => {
	for (const change of [
		{ stage: { name: "pilot", maxInstalls: 2 } },
		{ stage: { ...open.stage, maxInstalls: 11 } },
		{ legal: { state: "approved" } },
		{ decision: { state: "restricted-pilot", ...decided, tenants: [] } },
	])
		expect(checkDeploymentRelease({ ...open, ...change }).ok).toBe(false);
});
