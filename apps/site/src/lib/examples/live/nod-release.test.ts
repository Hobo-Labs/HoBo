import publication from "@hobo/example-nod/src/public-release.json" with {
	type: "json",
};
import { parseDeploymentRelease } from "@hobo/policy/deployment-release";
import { expect, it } from "vitest";
import { nodRelease, offlineProof, releaseView } from "./nod-release";

const at = Date.parse("2026-12-26T12:00:00Z");
const bundle = `sha256:${"a".repeat(64)}`;
const proof = "https://example.test/fixture";
const verified = {
	state: "verified",
	bundle,
	verifiedBy: "fixture reviewer",
	checkedOn: "2026-12-25",
	expiresOn: "2027-01-10",
	proof,
};
const open = parseDeploymentRelease({
	...publication.record,
	version: 2,
	switch: "on",
	target: { bundle, provider: "fixture", modelSignIn: "local" },
	decision: {
		state: "go",
		decidedBy: "fixture owner",
		decidedOn: "2026-12-25",
		retestOn: "2027-01-10",
		measured: ["fixture outcome"],
		knownGaps: [],
		proof,
	},
	legal: {
		state: "approved",
		reviewedBy: "fixture counsel",
		reviewedOn: "2026-12-25",
		proof,
	},
	support: {
		state: "staffed",
		accountable: "fixture lead",
		contact: "fixture channel",
		until: "2027-01-10",
	},
	stage: { name: "internal", accountable: "fixture lead", maxInstalls: 1 },
	evidence: {
		firstUse: verified,
		offline: verified,
		costs: verified,
		backup: verified,
		recovery: verified,
		cleanup: verified,
	},
});

it("opens for a complete record and closes by itself when its proof expires", () => {
	expect(releaseView(nodRelease(at, open)).reasons).toEqual([]);
	const expired = releaseView(nodRelease(Date.parse("2027-01-10"), open));
	expect(expired.summary).toContain("isn’t available");
	expect(expired.reasons).toEqual(
		expect.arrayContaining([
			"No support cover is available.",
			"Evidence for backup is not current.",
		]),
	);
});

it("shows the offline example only while its own proof is current", () => {
	const { evidence } = open;
	const otherBundle = { ...verified, bundle: `sha256:${"b".repeat(64)}` };
	const withdrawn = {
		state: "withdrawn",
		withdrawnBy: "fixture reviewer",
		withdrawnOn: "2026-12-26",
		because: "fixture outage",
	};
	expect(offlineProof(at, open)?.proof).toBe(proof);
	expect(offlineProof(at)).toBeUndefined();
	expect(offlineProof(Date.parse("2027-01-10"), open)).toBeUndefined();
	for (const offline of [otherBundle, withdrawn])
		expect(
			offlineProof(
				at,
				parseDeploymentRelease({ ...open, evidence: { ...evidence, offline } }),
			),
		).toBeUndefined();
});
