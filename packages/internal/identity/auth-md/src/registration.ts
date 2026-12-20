import { createHash } from "node:crypto";

import type { AuthMdDiscovery } from "./discovery.js";
import { authMdError } from "./errors.js";
import type { HttpPort } from "./http.js";
import { requestJsonOutcome } from "./http.js";
import {
	type AuthMdJsonValue,
	authMdJsonObject,
	authMdJsonString,
} from "./json.js";
import type { SensitiveRef } from "./redaction.js";
import { createSensitive } from "./redaction.js";
import type {
	HttpsUrl,
	Instant,
	RegistrationRef,
	Scope,
	SessionBinding,
} from "./types.js";
import {
	instantFrom,
	parseHttpsUrl,
	parseInstant,
	parseRegistrationRef,
	parseScopes,
	scopesAddedBy,
	scopesSubsetOf,
} from "./types.js";

export interface IdentityCredential {
	readonly identityAssertion: SensitiveRef<"identity-assertion">;
	readonly expiresAt: Instant;
}

export interface ClaimGrant {
	readonly claimEndpoint: HttpsUrl;
	readonly claimToken: SensitiveRef<"claim-token">;
	readonly expiresAt: Instant;
}

// domain-view: parsed derived type; wire form is AgentRegistrationRecord in data-models/auth_md.proto.
export interface AgentRegistration {
	readonly registrationRef: RegistrationRef;
	readonly preClaimScopes: readonly Scope[];
	readonly postClaimScopesOffered: readonly Scope[];
	readonly credential: IdentityCredential;
	readonly claim?: ClaimGrant;
	readonly binding: SessionBinding;
	readonly issuedAt: Instant;
	readonly phase: "pre-claim";
}

export interface RegisterAnonymousAgentOptions {
	readonly port: HttpPort;
	readonly discovery: AuthMdDiscovery;
	readonly binding: SessionBinding;
	readonly requestedScopes: readonly Scope[];
	readonly now?: () => Date;
}

export function materialHandle(...parts: readonly string[]): string {
	return createHash("sha256").update(parts.join("|"), "utf8").digest("hex");
}

export function identityCredential(
	registrationRef: RegistrationRef,
	assertion: AuthMdJsonValue | undefined,
	expires: AuthMdJsonValue | undefined,
): IdentityCredential {
	if (!authMdJsonString(assertion) || assertion.length === 0)
		throw authMdError(
			"AUTHMD_METADATA_INVALID",
			"response carried no identity_assertion",
			{ registrationRef },
		);
	const expiresAt = parseInstant(expires, "assertion_expires");
	return Object.freeze({
		identityAssertion: createSensitive(
			"identity-assertion",
			assertion,
			materialHandle(registrationRef, expiresAt, assertion),
		),
		expiresAt,
	});
}

export async function registerAnonymousAgent(
	options: RegisterAnonymousAgentOptions,
): Promise<AgentRegistration> {
	const { discovery, binding } = options;
	const endpoint = discovery.identityEndpoint;
	if (endpoint === undefined)
		throw authMdError(
			"AUTHMD_REGISTRATION_UNSUPPORTED",
			"authorization server metadata advertises no anonymous identity endpoint",
			{
				resource: discovery.metadata.resource,
				documentClaims: String(
					discovery.document?.declaresAnonymousRegistration ?? false,
				),
			},
		);
	if (
		new URL(binding.service).origin !==
		new URL(discovery.metadata.resource).origin
	)
		throw authMdError(
			"AUTHMD_REGISTRATION_UNSUPPORTED",
			"session binding names a different service than the discovered resource",
			{ service: binding.service, resource: discovery.metadata.resource },
		);
	if (!scopesSubsetOf(options.requestedScopes, discovery.effectiveScopes))
		throw authMdError(
			"AUTHMD_SCOPE_WIDENING_DENIED",
			"requested pre-claim scopes exceed the scopes the resource supports",
			{
				requested: options.requestedScopes.join(" "),
				supported: discovery.effectiveScopes.join(" "),
			},
		);

	const outcome = await requestJsonOutcome(options.port, endpoint, {
		method: "POST",
		rejectRedirects: true,
		jsonBody: { type: "anonymous" },
	});
	if (!outcome.ok)
		throw authMdError(
			outcome.error === "anonymous_not_enabled"
				? "AUTHMD_REGISTRATION_UNSUPPORTED"
				: "AUTHMD_DISCOVERY_FAILED",
			`anonymous registration was refused with ${outcome.error}`,
			{ error: outcome.error, status: String(outcome.status) },
		);
	return parseRegistrationResponse(outcome.body, options);
}

function parseClaimGrant(
	registrationRef: RegistrationRef,
	discovery: AuthMdDiscovery,
	record: Readonly<Record<string, AuthMdJsonValue>>,
): ClaimGrant | undefined {
	if (record.claim_url === undefined && record.claim_token === undefined)
		return undefined;
	const claimEndpoint = parseHttpsUrl(record.claim_url, "claim_url");
	if (
		new URL(claimEndpoint).origin !==
		new URL(discovery.authorizationServer.issuer).origin
	)
		throw authMdError(
			"AUTHMD_METADATA_INVALID",
			"claim_url must remain on the authorization server's issuer origin",
			{ registrationRef },
		);
	const token = record.claim_token;
	if (!authMdJsonString(token) || token.length === 0)
		throw authMdError(
			"AUTHMD_METADATA_INVALID",
			"registration names a claim_url but no claim_token",
			{ registrationRef },
		);
	const expiresAt = parseInstant(
		record.claim_token_expires,
		"claim_token_expires",
	);
	return Object.freeze({
		claimEndpoint,
		claimToken: createSensitive(
			"claim-token",
			token,
			materialHandle(registrationRef, expiresAt, token),
		),
		expiresAt,
	});
}

function parseRegistrationResponse(
	raw: AuthMdJsonValue,
	options: RegisterAnonymousAgentOptions,
): AgentRegistration {
	const record = authMdJsonObject(raw, "registration response");
	const registrationRef = parseRegistrationRef(
		record.registration_id,
		"registration_id",
	);
	if (record.registration_type !== "anonymous")
		throw authMdError(
			"AUTHMD_METADATA_INVALID",
			"anonymous registration returned another registration_type",
			{ registrationRef },
		);
	const granted = parseScopes(record.pre_claim_scopes, "pre_claim_scopes");
	const widened = scopesAddedBy(granted, options.requestedScopes);
	if (widened.length > 0)
		throw authMdError(
			"AUTHMD_SCOPE_WIDENING_DENIED",
			"registration granted scopes that were never requested",
			{
				granted: granted.join(" "),
				requested: options.requestedScopes.join(" "),
				widened: widened.join(" "),
			},
		);
	const registration: AgentRegistration = {
		registrationRef,
		preClaimScopes: granted,
		postClaimScopesOffered: parseScopes(
			record.post_claim_scopes,
			"post_claim_scopes",
		),
		credential: identityCredential(
			registrationRef,
			record.identity_assertion,
			record.assertion_expires,
		),
		binding: options.binding,
		issuedAt: instantFrom((options.now ?? (() => new Date()))()),
		phase: "pre-claim",
	};
	const claim = parseClaimGrant(registrationRef, options.discovery, record);
	if (claim !== undefined) Object.assign(registration, { claim });
	return Object.freeze(registration);
}
