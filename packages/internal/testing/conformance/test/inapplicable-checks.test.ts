import {
	DEFAULT_TRUST_REQUIREMENT,
	type DocumentedLifetime,
	evaluateTrust,
	type TrustProduct,
} from "@hobo/manifest-trust";
import { describe, expect, it } from "vitest";

import {
	type InapplicableCheckRecord,
	LIVE_ENV_KEYS,
	type LiveConformancePorts,
	runLiveAnonymousConformance,
	standardTrustChecksFrom,
} from "../src/live/index.js";
import {
	type BootstrapAttemptOutcome,
	type BootstrapAttemptRequest,
	runAnonymousConformance,
	UnsupportedCheckError,
} from "../src/suites/anonymous/index.js";
import {
	digestOf,
	PRODUCT_DEFINITION_DIGEST,
	REFERENCE_ANONYMOUS_PORTS,
	referenceBootstrapExecutor,
} from "../src/suites/anonymous/reference-adapter.js";

const HOUR = 3_600_000;
const TESTED_AT = Date.UTC(2026, 7, 9);
const SOURCE = {
	url: "https://docs.reference-cloud.example/anonymous",
	checkedAt: "2026-08-08",
};
const EXCUSES: InapplicableCheckRecord = {
	"binding.rotation-preserves-identity": "no-credential-survives-claim",
	"bootstrap.proof-of-work-bounded": "no-proof-of-work",
	"bootstrap.provider-reported-expiry": "expiry-documented-by-provider",
	"migration.cutover-after-verification": "no-export-path",
	"migration.export-integrity-digest": "no-export-path",
	"migration.import-verified-at-distinct-destination": "no-export-path",
	"migration.source-survives-failed-import": "no-export-path",
	"portability.export-profile": "no-export-path",
};
const PRODUCT: TrustProduct = {
	definitionId: "reference.static-site/v1",
	continuity: {
		endpoint: "preserved",
		data: "preserved",
		credentials: "revoked",
	},
	migrationProfiles: [],
	structuredCapabilities: {
		bootstrap: "anonymous-claimable",
		expirySource: "documented-window",
		claimDeadlineHours: 1,
	},
	supportsExport: false,
	supportsRotation: false,
	inapplicableChecks: EXCUSES,
};
const LIFETIME: DocumentedLifetime = {
	source: "provider-documentation",
	...SOURCE,
	windowMs: HOUR,
	createdAtMs: TESTED_AT,
	lastSeenAtMs: TESTED_AT + HOUR - 60_000,
	goneAtMs: TESTED_AT + HOUR + 60_000,
};

const unsupported = (what: string) => (): never => {
	throw new UnsupportedCheckError(what);
};

function siteBootstrap(request: BootstrapAttemptRequest) {
	if (
		request.caseId === "bootstrap/proof-of-work-bounded" ||
		request.caseId === "bootstrap/expiry-comes-from-provider"
	) {
		throw new UnsupportedCheckError("the product has no such step");
	}
	const { leaseExpiry: _, ...answer } = referenceBootstrapExecutor(request);
	return answer;
}

function ports(
	overrides: Partial<LiveConformancePorts> = {},
): LiveConformancePorts {
	return {
		...REFERENCE_ANONYMOUS_PORTS,
		bootstrap: siteBootstrap,
		binding: (request) =>
			request.step === "rotate"
				? unsupported("no credential to rotate")()
				: REFERENCE_ANONYMOUS_PORTS.binding(request),
		migration: unsupported("no export path"),
		observeDocumentedLifetime: async () => LIFETIME,
		now: () => TESTED_AT,
		newRunId: () => "abc123",
		provision: ({ kind, runTag, sequence }) => ({
			id: `${kind}-${sequence}`,
			kind,
			runTag,
		}),
		cleanup: (handles) => ({
			attempted: handles.map(({ id }) => id),
			destroyed: handles.map(({ id }) => id),
			leaked: [],
			detail: "gone",
		}),
		signer: { id: "test/v1", sign: (digest) => `sig:${digestOf(digest)}` },
		...overrides,
	};
}

const run = (
	overrides: Partial<LiveConformancePorts> = {},
	excuses: { readonly inapplicableChecks?: InapplicableCheckRecord } = {
		inapplicableChecks: EXCUSES,
	},
) =>
	runLiveAnonymousConformance({
		providerId: "reference-cloud",
		productDefinitionId: PRODUCT.definitionId,
		productDefinitionDigest: PRODUCT_DEFINITION_DIGEST,
		adapterVersion: "1.0.0",
		providerClass: "established",
		creatorAuthorityAfterClaim: "absent",
		claimActionCount: 1,
		realizations: ["native"],
		sponsorBacked: false,
		sourceRefs: [SOURCE],
		...excuses,
		resourceKinds: ["site"],
		env: {
			[LIVE_ENV_KEYS.enable]: "1",
			[LIVE_ENV_KEYS.providers]: "reference-cloud",
			[LIVE_ENV_KEYS.credentialRef]:
				"hobo-secret://tenant-1/live-conformance/reference-cloud",
			[LIVE_ENV_KEYS.providerDocsCheckedAt]: "2026-08-08",
		},
		ports: ports(overrides),
	});

describe("the kind of resource a live run asks for", () => {
	it("is the product's own, except where the case must be refused", async () => {
		const asked = new Map<string, string>();
		await run({
			bootstrap: (request) => {
				asked.set(request.caseId, request.requestedResourceKind);
				return siteBootstrap(request);
			},
		});
		expect(asked.get("bootstrap/allowlist-refuses-unlisted-kind")).toBe(
			"gpu-cluster",
		);
		asked.delete("bootstrap/allowlist-refuses-unlisted-kind");
		expect([...new Set(asked.values())]).toEqual(["site"]);
	});
});

describe("a live run of a product some checks cannot apply to", () => {
	it("emits evidence the real gate accepts with the product definition", async () => {
		const { artifact } = await run();
		const verdict = (product?: TrustProduct) =>
			evaluateTrust(
				artifact.evidence,
				DEFAULT_TRUST_REQUIREMENT,
				TESTED_AT + 2 * HOUR,
				{ id: "test/v1", verify: () => "valid" },
				product,
			);
		expect(verdict(PRODUCT).reasons).toEqual([]);
		expect(verdict(PRODUCT).selectable).toBe(true);
		expect(verdict().selectable).toBe(false);
		expect(artifact.evidence.inapplicableChecks).toEqual(EXCUSES);
		expect(artifact.evidence.documentedLifetime).toEqual(LIFETIME);
		for (const check of Object.keys(EXCUSES)) {
			expect(artifact.evidence.checks).not.toHaveProperty([check]);
		}
	});

	it("leaves the checks unknown when nothing excuses them", async () => {
		const { artifact } = await run({}, {});
		expect(artifact.evidence.checks["conformance.suite"]).toBe("unknown");
		expect(artifact.evidence.checks["migration.export-integrity-digest"]).toBe(
			"unknown",
		);
	});

	it("refuses to excuse a check that ran and failed", async () => {
		await expect(
			run({
				migration: () => {
					throw new Error("export broke");
				},
			}),
		).rejects.toMatchObject({ code: "EVIDENCE_EXCUSES_APPLICABLE_CHECK" });
	});

	it("refuses to excuse a check that ran and passed", async () => {
		await expect(
			run({ migration: REFERENCE_ANONYMOUS_PORTS.migration }),
		).rejects.toThrow("ended as pass");
	});

	it("refuses when any bootstrap shows proof of work or a reported expiry", async () => {
		const showing = (
			extra: Partial<
				Pick<BootstrapAttemptOutcome, "leaseExpiry" | "proofOfWork">
			>,
		) => ({
			bootstrap: (request: BootstrapAttemptRequest) => ({
				...siteBootstrap(request),
				...extra,
			}),
		});
		await expect(
			run(
				showing({
					proofOfWork: { iterations: 1, ceiling: 1, completed: true },
				}),
			),
		).rejects.toThrow(
			"check bootstrap.proof-of-work-bounded is excused, but case bootstrap/advertised-class-holds shows that it applies",
		);
		await expect(
			run(
				showing({
					leaseExpiry: { source: "provider-response", expiresAtMs: TESTED_AT },
				}),
			),
		).rejects.toThrow("bootstrap.provider-reported-expiry is excused, but");
	});

	it("refuses a documented expiry nobody watched run out", async () => {
		await expect(run({ observeDocumentedLifetime: undefined })).rejects.toThrow(
			"only with a documentedLifetime",
		);
	});

	it("cleans up when watching the resource run out fails", async () => {
		const cleaned: string[] = [];
		await expect(
			run({
				observeDocumentedLifetime: async () => {
					throw new Error("still there after the documented hour");
				},
				cleanup: (handles) => {
					cleaned.push(...handles.map(({ id }) => id));
					return {
						attempted: cleaned,
						destroyed: cleaned,
						leaked: [],
						detail: "gone",
					};
				},
			}),
		).rejects.toThrow("still there after the documented hour");
		expect(cleaned).toEqual(["site-0"]);
	});

	it("still fails rotation when the old credential works after the claim", async () => {
		const { artifact } = await run({
			claim: async (request) => ({
				...((await REFERENCE_ANONYMOUS_PORTS.claim(request)) as object),
				...(request.step === "replay-pre-claim-credential"
					? { preClaimCredentialAccepted: true }
					: undefined),
			}),
		});
		expect(artifact.evidence.checks["credential.rotation"]).toBe("fail");
		expect(artifact.evidence.checks["conformance.suite"]).toBe("fail");
	});

	it("does not excuse the export profile while an export check applies", async () => {
		const reports = await runAnonymousConformance(REFERENCE_ANONYMOUS_PORTS);
		expect(() =>
			standardTrustChecksFrom(reports, {
				"portability.export-profile": "no-export-path",
			}),
		).toThrow("cannot be inapplicable while");
	});
});
