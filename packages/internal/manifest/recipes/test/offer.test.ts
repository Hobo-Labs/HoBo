import { describe, expect, it } from "vitest";
import {
	acceptOffer,
	assertOfferIsSecretFree,
	buildDeploymentOffer,
	canonicalOfferBytes,
	compileRecipe,
	type DedicatedServerTerms,
	type DeploymentOffer,
	declineOffer,
	OfferSecretLeakError,
	type OfferSigner,
	offerDigest,
	parseDeploymentRequest,
	parseSolutionRecipe,
	type RecipeCompilationAccepted,
	type SolutionRecipe,
	type VerifyDeclineInput,
	verifyAcceptance,
	verifyDecline,
} from "../src/index.js";
import {
	compileInputForServer,
	findStandardRecipe,
	PRIVATE_SERVER,
	SERVER_TERMS,
} from "./catalog.js";
import {
	CATALOG_DIGEST,
	capabilityFor,
	compileInputFor,
	ISSUER,
	NOW,
	OWNER,
	OWNER_SIGNER,
	PROFILE_REGISTRY_DIGEST,
	requestForRecipe,
	SIGNER,
} from "./fixtures.js";

function requireRecipe(id: string): SolutionRecipe {
	const recipe = findStandardRecipe(id);
	if (recipe === undefined) throw new Error(`missing fixture recipe ${id}`);
	return recipe;
}

const sqlApi = requireRecipe("recipe.cloudflare-neon.portable-sql-api/v1");
const inbox = requireRecipe("recipe.cloudflare.claimable-webhook-inbox/v1");

function compiled(recipe: SolutionRecipe): RecipeCompilationAccepted {
	const compilation = compileRecipe(compileInputFor(recipe));
	if (!compilation.ok)
		throw new Error(`fixture recipe ${recipe.id} did not compile`);
	return compilation;
}

function offerFor(recipe: SolutionRecipe, issuedAtMs = NOW): DeploymentOffer {
	return buildDeploymentOffer({
		compilation: compiled(recipe),
		recipe,
		request: requestForRecipe(recipe),
		catalogDigest: CATALOG_DIGEST,
		profileRegistryDigest: PROFILE_REGISTRY_DIGEST,
		issuedAtMs,
		signer: SIGNER,
	});
}

describe("buildDeploymentOffer", () => {
	it("renders the whole proposal a caller consents to", () => {
		const offer = offerFor(sqlApi);
		expect(offer.schemaVersion).toBe("hobo.deployment-offer/v1");
		expect(offer.recipeId).toBe("recipe.cloudflare-neon.portable-sql-api/v1");
		expect(offer.providers.map((provider) => provider.providerId)).toEqual([
			"cloudflare",
			"neon",
		]);
		expect(offer.placements.map((placement) => placement.placementId)).toEqual([
			"api",
			"db",
		]);
		expect(offer.claimSummary.actionCount).toBe(2);
		expect(offer.claimSummary.providerCount).toBe(2);
		expect(offer.claimSummary.atomicity).toBe("best-effort-saga");
		expect(offer.guestLeases).toHaveLength(2);
		expect(offer.expiresAtMs).toBe(NOW + sqlApi.bootstrap.offerTtlMs);
		expect(offer.signature.payloadDigest).toMatch(/^sha256:[0-9a-f]{64}$/u);
	});

	it("reports a provider as resource-only only when every Yard it owns is", () => {
		const offer = offerFor(sqlApi);
		expect(offer.providers).toEqual([
			{ providerId: "cloudflare", sponsored: false, resourceOnly: false },
			{ providerId: "neon", sponsored: false, resourceOnly: true },
		]);
	});

	it("is byte-identical for the same compilation and issue instant", () => {
		expect(canonicalOfferBytes(offerFor(sqlApi))).toBe(
			canonicalOfferBytes(offerFor(sqlApi)),
		);
		expect(offerDigest(offerFor(sqlApi))).toBe(offerDigest(offerFor(sqlApi)));
	});

	it("refuses a non-positive issue instant and a malformed digest", () => {
		const compilation = compiled(inbox);
		const shared = {
			compilation,
			recipe: inbox,
			request: requestForRecipe(inbox),
			profileRegistryDigest: PROFILE_REGISTRY_DIGEST,
			signer: SIGNER,
		};
		expect(() =>
			buildDeploymentOffer({
				...shared,
				catalogDigest: CATALOG_DIGEST,
				issuedAtMs: 0,
			}),
		).toThrow(/issuedAtMs/u);
		expect(() =>
			buildDeploymentOffer({
				...shared,
				catalogDigest: "nope",
				issuedAtMs: NOW,
			}),
		).toThrow(/catalogDigest/u);
	});
});

describe("secret containment", () => {
	it("carries no secret-shaped string anywhere in its canonical bytes", () => {
		const bytes = canonicalOfferBytes(offerFor(sqlApi));
		expect(bytes).not.toMatch(/https?:\/\//iu);
		expect(bytes).not.toMatch(/postgres(?:ql)?:\/\//iu);
		expect(bytes).not.toMatch(/\bbearer\s/iu);
		expect(bytes).not.toMatch(/-----BEGIN/u);
		// Digests and refs are fine; the point is that nothing resolvable ships.
		expect(bytes).toContain("sha256:");
	});

	it("refuses to build an offer whose deployment ref is a claim URL", () => {
		const request = parseDeploymentRequest({
			deploymentRef: "https://claim.example.invalid/accept?token=abc123",
			capabilities: inbox.placements.map((placement) =>
				capabilityFor(placement.capabilityRef, placement.satisfiesProfileId),
			),
			requestedSemantics: inbox.delivers,
		});
		const compilation = compileRecipe(compileInputFor(inbox, { request }));
		if (!compilation.ok)
			throw new Error("the URL should reach the offer, not the gates");
		expect(() =>
			buildDeploymentOffer({
				compilation,
				recipe: inbox,
				request,
				catalogDigest: CATALOG_DIGEST,
				profileRegistryDigest: PROFILE_REGISTRY_DIGEST,
				issuedAtMs: NOW,
				signer: SIGNER,
			}),
		).toThrow(OfferSecretLeakError);
	});

	it("refuses to build an offer whose consent text smuggles a token URL", () => {
		const leaky = parseSolutionRecipe({
			...inbox,
			id: "recipe.test.leaky-consents/v1",
			bootstrap: {
				...inbox.bootstrap,
				requiredConsents: ["visit https://claim.example.invalid/?token=abc123"],
			},
		});
		expect(() => offerFor(leaky)).toThrow(OfferSecretLeakError);
	});

	it("names the offending path without echoing the value", () => {
		const offer = offerFor(inbox);
		const leaked: DeploymentOffer = {
			...offer,
			trustEvidenceRefs: ["Bearer sk_live_abcdefghijklmnop"],
		};
		try {
			assertOfferIsSecretFree(leaked);
			throw new Error("expected the scan to reject a bearer token");
		} catch (error) {
			expect(error).toBeInstanceOf(OfferSecretLeakError);
			// SAFETY: assertion to `error as OfferSecretLeakError` is required at this boundary.
			const failure = error as OfferSecretLeakError;
			expect(failure.path).toBe("offer.payload.trustEvidenceRefs[0]");
			expect(failure.message).not.toContain("sk_live_abcdefghijklmnop");
		}
	});
});

describe("acceptance binding", () => {
	it("binds a consent to the offer, topology, resolution, and catalog together", () => {
		const offer = offerFor(sqlApi);
		const acceptance = acceptOffer({
			offer,
			subjectRef: OWNER.subjectRef,
			acceptedAtMs: NOW + 1000,
			consents: [...offer.requiredConsents],
			signer: OWNER_SIGNER,
		});
		expect(acceptance.offerDigest).toBe(offerDigest(offer));
		expect(acceptance.topologyDigest).toBe(offer.topologyDigest);
		expect(acceptance.catalogDigest).toBe(offer.catalogDigest);
		expect(
			verifyAcceptance({
				acceptance,
				offer,
				catalogDigest: offer.catalogDigest,
				nowMs: NOW + 1000,
				issuer: ISSUER,
				owner: OWNER,
			}),
		).toEqual({ valid: true, reasons: [] });
	});

	it("invalidates a prior acceptance when the catalog digest moves", () => {
		const offer = offerFor(sqlApi);
		const acceptance = acceptOffer({
			offer,
			subjectRef: OWNER.subjectRef,
			acceptedAtMs: NOW + 1000,
			consents: [...offer.requiredConsents],
			signer: OWNER_SIGNER,
		});
		const verification = verifyAcceptance({
			acceptance,
			offer,
			catalogDigest:
				"sha256:1111111111111111111111111111111111111111111111111111111111111111",
			nowMs: NOW + 1000,
			issuer: ISSUER,
			owner: OWNER,
		});
		expect(verification.valid).toBe(false);
		expect(verification.reasons.map((reason) => reason.code)).toEqual([
			"CATALOG_DIGEST_MISMATCH",
		]);
		expect(verification.reasons[0]?.detail).toContain("requires a new consent");
	});

	it("invalidates an acceptance carried onto a different recipe's offer", () => {
		const original = offerFor(sqlApi);
		const substituted = offerFor(inbox);
		const acceptance = acceptOffer({
			offer: original,
			subjectRef: OWNER.subjectRef,
			acceptedAtMs: NOW + 1000,
			consents: [...original.requiredConsents],
			signer: OWNER_SIGNER,
		});
		const verification = verifyAcceptance({
			acceptance,
			offer: substituted,
			catalogDigest: substituted.catalogDigest,
			nowMs: NOW + 1000,
			issuer: ISSUER,
			owner: OWNER,
		});
		expect(verification.valid).toBe(false);
		expect(verification.reasons.map((reason) => reason.code)).toEqual([
			"OFFER_DIGEST_MISMATCH",
			"OFFER_ID_MISMATCH",
			"RESOLUTION_DIGEST_MISMATCH",
			"TOPOLOGY_DIGEST_MISMATCH",
		]);
	});

	it("rejects an expired offer and a missing consent", () => {
		const offer = offerFor(inbox);
		const acceptance = acceptOffer({
			offer,
			subjectRef: OWNER.subjectRef,
			acceptedAtMs: NOW + 1000,
			consents: [],
			signer: OWNER_SIGNER,
		});
		const verification = verifyAcceptance({
			acceptance,
			offer,
			catalogDigest: offer.catalogDigest,
			nowMs: offer.expiresAtMs,
			issuer: ISSUER,
			owner: OWNER,
		});
		expect(verification.valid).toBe(false);
		expect(new Set(verification.reasons.map((reason) => reason.code))).toEqual(
			new Set(["CONSENT_MISSING", "OFFER_EXPIRED"]),
		);
	});

	it("requires fresh consent for changes to each approved term", () => {
		const offer = offerFor(inbox);
		const acceptance = acceptOffer({
			offer,
			subjectRef: OWNER.subjectRef,
			acceptedAtMs: NOW,
			consents: offer.requiredConsents,
			signer: OWNER_SIGNER,
		});
		const changes: Partial<DeploymentOffer>[] = [
			{
				providers: offer.providers.map((provider) => ({
					...provider,
					providerId: "replacement",
				})),
			},
			{ expiresAtMs: offer.expiresAtMs - 1 },
			{
				credentialCustody:
					offer.credentialCustody === "secret-ref" ? "plaintext" : "secret-ref",
			},
			{
				persistence:
					offer.persistence === "persistent" ? "ephemeral" : "persistent",
			},
			{
				placements: offer.placements.map((placement) => ({
					...placement,
					capabilityRef: "changed",
				})),
			},
			{
				claimSummary: {
					...offer.claimSummary,
					actionCount: offer.claimSummary.actionCount + 1,
				},
			},
			{ topologyDigest: offerFor(sqlApi).topologyDigest },
		];
		for (const change of changes) {
			const result = verifyAcceptance({
				offer: { ...offer, ...change },
				acceptance,
				catalogDigest: offer.catalogDigest,
				nowMs: NOW,
				issuer: ISSUER,
				owner: OWNER,
			});
			expect(result.valid).toBe(false);
			expect(result.reasons.map((reason) => reason.code)).toContain(
				"OFFER_DIGEST_MISMATCH",
			);
		}
	});

	it("requires fresh consent for changes to each server term", () => {
		const serverOffer = (server?: DedicatedServerTerms) => {
			const recipe = parseSolutionRecipe({
				...PRIVATE_SERVER,
				placements: PRIVATE_SERVER.placements.map((placement) => ({
					...placement,
					...(server ? { server } : undefined),
				})),
			});
			const input = compileInputForServer(recipe);
			const compilation = compileRecipe(input);
			if (!compilation.ok)
				throw new Error(JSON.stringify(compilation.rejections));
			return buildDeploymentOffer({
				compilation,
				recipe,
				request: input.request,
				catalogDigest: input.catalogDigest,
				profileRegistryDigest: PROFILE_REGISTRY_DIGEST,
				issuedAtMs: NOW,
				signer: SIGNER,
			});
		};
		const offer = serverOffer(SERVER_TERMS);
		expect(offer.placements[0]?.server).toEqual(SERVER_TERMS);
		const acceptance = acceptOffer({
			offer,
			subjectRef: OWNER.subjectRef,
			acceptedAtMs: NOW,
			consents: offer.requiredConsents,
			signer: OWNER_SIGNER,
		});
		const reasonsFor = (candidate: DeploymentOffer) =>
			verifyAcceptance({
				offer: candidate,
				acceptance,
				catalogDigest: offer.catalogDigest,
				nowMs: NOW,
				issuer: ISSUER,
				owner: OWNER,
			}).reasons.map((reason) => reason.code);
		expect(reasonsFor(offer)).toEqual([]);
		const changes: readonly Partial<DedicatedServerTerms>[] = [
			{ region: "ams3" },
			{ size: "s-4vcpu-8gb" },
			{ image: "ubuntu-26-04-x64" },
			{ minimumVcpus: 3 },
			{ minimumMemoryMb: 8192 },
			{ minimumDiskGb: 81 },
			{ hours: 25 },
			{ maximumUsdMicros: 1_000_001 },
			{ setupDigest: `sha256:${"b".repeat(64)}` },
			{ publicWeb: true },
		];
		expect(changes.flatMap(Object.keys).sort()).toEqual(
			[...Object.keys(SERVER_TERMS), "publicWeb"].sort(),
		);
		const variants = changes.map((change) => ({ ...SERVER_TERMS, ...change }));
		for (const server of [undefined, ...variants]) {
			expect(reasonsFor(serverOffer(server))).toEqual([
				"OFFER_DIGEST_MISMATCH",
				"OFFER_ID_MISMATCH",
				"RESOLUTION_DIGEST_MISMATCH",
				"TOPOLOGY_DIGEST_MISMATCH",
			]);
			const altered = {
				...offer,
				placements: offer.placements.map(({ server: _, ...placement }) => ({
					...placement,
					...(server ? { server } : undefined),
				})),
			};
			expect(reasonsFor(altered)).toContain("OFFER_SIGNATURE_INVALID");
		}
	});

	it("checks consent time against issuance, expiry and the verification clock", () => {
		const offer = offerFor(inbox);
		const check = (acceptedAtMs: number, nowMs: number) =>
			verifyAcceptance({
				offer,
				acceptance: acceptOffer({
					offer,
					subjectRef: OWNER.subjectRef,
					acceptedAtMs,
					consents: offer.requiredConsents,
					signer: OWNER_SIGNER,
				}),
				catalogDigest: offer.catalogDigest,
				nowMs,
				issuer: ISSUER,
				owner: OWNER,
			});
		expect(check(NOW, NOW).valid).toBe(true);
		for (const result of [
			check(NOW - 1, NOW),
			check(NOW + 1, NOW),
			check(offer.expiresAtMs, offer.expiresAtMs),
			check(NOW, Number.NaN),
		]) {
			expect(result.reasons.map((reason) => reason.code)).toContain(
				"ACCEPTANCE_TIME_INVALID",
			);
		}
	});

	it("detects a tampered acceptance record", () => {
		const offer = offerFor(inbox);
		const acceptance = acceptOffer({
			offer,
			subjectRef: OWNER.subjectRef,
			acceptedAtMs: NOW + 1000,
			consents: [...offer.requiredConsents],
			signer: OWNER_SIGNER,
		});
		const verification = verifyAcceptance({
			acceptance: { ...acceptance, subjectRef: "guest/someone-else" },
			offer,
			catalogDigest: offer.catalogDigest,
			nowMs: NOW + 1000,
			issuer: ISSUER,
			owner: OWNER,
		});
		expect(verification.valid).toBe(false);
		expect(verification.reasons.map((reason) => reason.code)).toEqual([
			"ACCEPTANCE_DIGEST_MISMATCH",
			"ACCEPTANCE_SIGNATURE_INVALID",
			"SUBJECT_UNAUTHORIZED",
		]);
	});

	it("refuses a consent signed by an untrusted key or given by another subject", () => {
		const offer = offerFor(inbox);
		const check = (
			subjectRef: string,
			offerSigner = SIGNER,
			acceptanceSigner = OWNER_SIGNER,
		) => {
			const signed = {
				...offer,
				signature: {
					...offer.signature,
					keyId: offerSigner.keyId,
					signature: offerSigner.sign(offer.signature.payloadDigest),
				},
			};
			return verifyAcceptance({
				acceptance: acceptOffer({
					offer: signed,
					subjectRef,
					acceptedAtMs: NOW,
					consents: offer.requiredConsents,
					signer: acceptanceSigner,
				}),
				offer: signed,
				catalogDigest: offer.catalogDigest,
				nowMs: NOW,
				issuer: ISSUER,
				owner: OWNER,
			}).reasons.map((reason) => reason.code);
		};
		const forged = (signer: OfferSigner) => ({
			...signer,
			sign: () => "sig:forged",
		});
		expect(check(OWNER.subjectRef)).toEqual([]);
		expect(check("guest/someone-else")).toEqual(["SUBJECT_UNAUTHORIZED"]);
		for (const signer of [SIGNER, forged(OWNER_SIGNER)]) {
			expect(check(OWNER.subjectRef, SIGNER, signer)).toEqual([
				"ACCEPTANCE_SIGNATURE_INVALID",
			]);
		}
		for (const signer of [OWNER_SIGNER, forged(SIGNER)]) {
			expect(check(OWNER.subjectRef, signer)).toEqual([
				"OFFER_SIGNATURE_INVALID",
			]);
		}
	});

	it("never signs a consent or subject that carries a secret", () => {
		const offer = offerFor(inbox);
		const claimUrl = "https://claim.example.invalid/?token=abc123";
		expect(() =>
			acceptOffer({
				offer,
				subjectRef: OWNER.subjectRef,
				acceptedAtMs: NOW,
				consents: [claimUrl],
				signer: OWNER_SIGNER,
			}),
		).toThrow(OfferSecretLeakError);
		expect(() =>
			declineOffer({
				offer,
				subjectRef: OWNER.subjectRef,
				declinedAtMs: NOW,
				signer: { ...OWNER_SIGNER, keyId: claimUrl },
			}),
		).toThrow(OfferSecretLeakError);
	});
});

describe("declining an offer", () => {
	it("signs a refusal that holds for that offer and subject only", () => {
		const offer = offerFor(inbox);
		const decline = declineOffer({
			offer,
			subjectRef: OWNER.subjectRef,
			declinedAtMs: NOW,
			signer: OWNER_SIGNER,
		});
		const check = (overrides: Partial<VerifyDeclineInput> = {}) =>
			verifyDecline({
				decline,
				offer,
				nowMs: NOW,
				issuer: ISSUER,
				owner: OWNER,
				...overrides,
			});
		expect(decline.offerDigest).toBe(offerDigest(offer));
		expect(check()).toBe(true);
		expect(check({ offer: offerFor(sqlApi) })).toBe(false);
		expect(
			check({ owner: { ...OWNER, subjectRef: "guest/someone-else" } }),
		).toBe(false);
		expect(check({ decline: { ...decline, declinedAtMs: NOW + 1 } })).toBe(
			false,
		);
		expect(check({ issuer: OWNER })).toBe(false);
		expect(check({ owner: { ...OWNER, ...ISSUER } })).toBe(false);
		expect(check({ nowMs: NOW - 1 })).toBe(false);
	});

	it("refuses a decision without an instant or a named subject", () => {
		const decide = (declinedAtMs: number, subjectRef: string) => () =>
			declineOffer({
				offer: offerFor(inbox),
				subjectRef,
				declinedAtMs,
				signer: OWNER_SIGNER,
			});
		expect(decide(0, OWNER.subjectRef)).toThrow(/declinedAtMs/u);
		expect(decide(NOW, " ")).toThrow(/subjectRef/u);
	});
});
