import type { HoboManifest } from "@hobo/bindles";
import type { JsonObject } from "@hobo/core/json";
import { parseDeploymentRelease } from "@hobo/policy/deployment-release";
import { canonicalManifestHash } from "@hobo-labs/sdk";

const proof = "https://example.test/fixture";

export function admittingRelease(
	manifest: HoboManifest,
	provider: string,
	now: number,
	change: JsonObject = {},
) {
	const day = (offset: number) =>
		new Date(now + offset * 86_400_000).toISOString().slice(0, 10);
	const bundle = canonicalManifestHash(manifest);
	const verified = {
		state: "verified",
		bundle,
		verifiedBy: "fixture reviewer",
		checkedOn: day(-1),
		expiresOn: day(5),
		proof,
	};
	return parseDeploymentRelease({
		schema: "hobo.deployment-release/v1",
		application: "sample",
		version: 1,
		switch: "on",
		images: ["registry.test/sample"],
		target: { bundle, provider, modelSignIn: "local" },
		decision: {
			state: "go",
			decidedBy: "fixture owner",
			decidedOn: day(-1),
			retestOn: day(5),
			measured: ["fixture outcome"],
			knownGaps: [],
			proof,
		},
		legal: {
			state: "approved",
			reviewedBy: "fixture counsel",
			reviewedOn: day(-1),
			proof,
		},
		support: {
			state: "staffed",
			accountable: "fixture lead",
			contact: "fixture channel",
			until: day(5),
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
		...change,
	});
}
