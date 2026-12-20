import { create } from "@bufbuild/protobuf";
import type { ClaimBundle } from "@hobo/claims";
import {
	type AgentRegistration,
	type AuthMdDiscovery,
	createSensitive,
	discloseSensitive,
	discoverAuthMd,
	type HttpPort,
	initiateHumanClaim,
	isAuthMdError,
	materialHandle,
	parseHttpsUrl,
	parseInstant,
	parseRegistrationRef,
	parseScopes,
	registerAnonymousAgent,
	type Scope,
	type SessionBinding,
} from "@hobo/identity-auth-md";
import {
	type ClaimActionOpener,
	type ParsedSecretStoreEvidence,
	parseSecretStoreEvidence,
	SECRET_STORE_CLAIM_ITEM,
	SecretStoreError,
	SecretStoreEvidenceSchema,
	secretStoreBundleId,
	secretStoreClaimBundle,
	secretStoreClaimItem,
	secretStoreError,
} from "@hobo/identity-secret-store-claim";
import {
	checkAuthMdSealedClaim,
	type ParsedAuthMdSealedClaim,
} from "./_generated/cue/secret_store_claim/parse.js";
import { type ClaimActionCustody, sealCustodyAction } from "./claim-custody.js";
import { claimClock, claimInstant } from "./claim-time.js";

// public-contract: the claim item's provider id; `hobo claim open` redeems with it.
export const AUTH_MD_PROVIDER_ID = "auth-md";

/** Probe one candidate store. Never throws for an absent or refusing store. */
export async function probeAuthMdStore(input: {
	readonly port: HttpPort;
	readonly resource: string;
	readonly requiredScopes?: readonly Scope[];
}): Promise<
	Readonly<{
		evidence: ParsedSecretStoreEvidence;
		discovery?: AuthMdDiscovery;
	}>
> {
	const unavailable = (detail: string) => ({
		evidence: parseSecretStoreEvidence(
			create(SecretStoreEvidenceSchema, {
				kind: "auth-md",
				available: false,
				detail,
			}),
		),
	});
	let discovery: AuthMdDiscovery;
	try {
		discovery = await discoverAuthMd({
			port: input.port,
			resource: input.resource,
		});
	} catch (error) {
		return unavailable(
			isAuthMdError(error)
				? `no usable auth.md metadata (${error.code})`
				: "no usable auth.md metadata",
		);
	}
	if (!discovery.anonymousRegistrationSupported)
		return unavailable("auth.md metadata advertises no anonymous registration");
	const missing = (input.requiredScopes ?? []).filter(
		(scope) => !discovery.effectiveScopes.includes(scope),
	);
	if (missing.length > 0)
		return unavailable(`auth.md metadata lacks ${missing.join(", ")}`);
	return {
		evidence: parseSecretStoreEvidence(
			create(SecretStoreEvidenceSchema, {
				kind: "auth-md",
				available: true,
			}),
		),
		discovery,
	};
}

export async function provisionAuthMdStore(
	input: {
		readonly port: HttpPort;
		readonly discovery: AuthMdDiscovery;
		readonly binding: SessionBinding;
		readonly requestedScopes: readonly Scope[];
		readonly email: string;
		readonly deploymentRef: string;
		readonly now: Date;
	} & ClaimActionCustody,
): Promise<Readonly<{ registration: AgentRegistration; bundle: ClaimBundle }>> {
	const nowMs = claimClock(input.now);
	let registration: AgentRegistration;
	try {
		registration = await registerAnonymousAgent({
			port: input.port,
			discovery: input.discovery,
			binding: input.binding,
			requestedScopes: input.requestedScopes,
			now: () => input.now,
		});
	} catch (error) {
		throw new SecretStoreError(
			"SECRET_STORE_PROVIDER_FAILED",
			isAuthMdError(error)
				? `auth.md registration failed (${error.code})`
				: "auth.md registration failed",
		);
	}
	const claim = registration.claim;
	if (claim === undefined)
		throw new SecretStoreError(
			"SECRET_STORE_PROVIDER_FAILED",
			"auth.md registration carried no claim_url and claim_token",
		);
	const sealed = sealedClaim(
		checkAuthMdSealedClaim({
			registrationRef: registration.registrationRef,
			claimUrl: claim.claimEndpoint,
			claimToken: discloseSensitive(claim.claimToken),
			claimTokenExpiresAt: claim.expiresAt,
			email: input.email,
			postClaimScopes: [...input.requestedScopes],
		}),
	);
	const deadlineMs = claimInstant(Date.parse(claim.expiresAt));
	const bundleId = secretStoreBundleId(input.deploymentRef, nowMs);
	const action = await sealCustodyAction(input, {
		id: `${bundleId}.owner`,
		audience: AUTH_MD_PROVIDER_ID,
		value: JSON.stringify(sealed),
		expiresAtMs: deadlineMs,
		nowMs,
		singleUse: false,
	});
	return Object.freeze({
		registration,
		bundle: secretStoreClaimBundle({
			id: bundleId,
			deploymentRef: input.deploymentRef,
			items: [
				secretStoreClaimItem({
					id: SECRET_STORE_CLAIM_ITEM,
					subjectRef: input.discovery.metadata.resource,
					providerId: AUTH_MD_PROVIDER_ID,
					strategy: "auth-md",
					mode: "account-claim",
					oneTimeActionRef: action,
					deadlineMs,
					credentials: "rotated",
					creatorAuthorityAfterClaim: "reauthorization-required",
					verificationRef: `authmd-registration:${registration.registrationRef}`,
				}),
			],
		}),
	});
}

function sealedClaim(
	checked: ReturnType<typeof checkAuthMdSealedClaim>,
): ParsedAuthMdSealedClaim {
	if (checked.ok) return checked.value;
	return secretStoreError(
		"SECRET_STORE_INVALID",
		`the sealed auth.md claim failed #AuthMdSealedClaim at ${checked.violations
			.map((violation) => violation.path || "/")
			.join(", ")}`,
	);
}

export function authMdClaimActionOpener(port: HttpPort): ClaimActionOpener {
	return async ({ sealedValue, nowMs }) => {
		const sealed = sealedClaim(checkAuthMdSealedClaim(JSON.parse(sealedValue)));
		try {
			const registrationRef = parseRegistrationRef(sealed.registrationRef);
			const expiresAt = parseInstant(sealed.claimTokenExpiresAt);
			const scopes = parseScopes(sealed.postClaimScopes);
			const initiation = await initiateHumanClaim({
				port,
				registration: {
					registrationRef,
					postClaimScopesOffered: scopes,
					claim: {
						claimEndpoint: parseHttpsUrl(sealed.claimUrl),
						claimToken: createSensitive(
							"claim-token",
							sealed.claimToken,
							materialHandle(registrationRef, expiresAt, sealed.claimToken),
						),
						expiresAt,
					},
				},
				email: sealed.email,
				requestedPostClaimScopes: scopes,
				now: () => new Date(nowMs),
			});
			return {
				verificationUri: initiation.claimUrl,
				userCode: discloseSensitive(initiation.userCode),
				expiresAtMs: Date.parse(initiation.expiresAt),
			};
		} catch (error) {
			throw new SecretStoreError(
				"SECRET_STORE_PROVIDER_FAILED",
				isAuthMdError(error)
					? `auth.md claim initiation failed (${error.code})`
					: "auth.md claim initiation failed",
			);
		}
	};
}
