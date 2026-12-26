import { canonicalManifestHash, parseManifest } from "@hobo/bindles";
import { parseDeploymentRelease } from "@hobo/policy/deployment-release";

const proof = "https://example.test/fixture";
const dayMs = 86_400_000;
const day = (offset: number) =>
	new Date(Date.now() + offset * dayMs).toISOString().slice(0, 10);

export const manifest = (annotations: Record<string, Record<string, string>>) =>
	parseManifest({
		schema: "hobo.manifest/v1",
		componentHost: { kind: "wasmtime", version: "1.0.0" },
		resources: { server: { type: "data.v1", port: "kv", annotations } },
	});
export const sample = manifest({
	release: { application: "sample", modelSignIn: "local" },
});
const bundle = canonicalManifestHash(sample);

export const release = (version: number, provider = "self") => {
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
		version,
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
	});
};
