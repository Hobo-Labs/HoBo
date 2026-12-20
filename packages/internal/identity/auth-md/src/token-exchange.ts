import type { ClaimedAgentPrincipal } from "./claim.js";
import type { AuthMdDiscovery } from "./discovery.js";
import {
	assertGrantTypeSupported,
	JWT_BEARER_GRANT_TYPE,
} from "./discovery.js";
import { authMdError } from "./errors.js";
import { type HttpPort, requestBounded, requestJsonOutcome } from "./http.js";
import { authMdJsonObject } from "./json.js";
import {
	createSensitive,
	discloseSensitive,
	type SensitiveRef,
} from "./redaction.js";
import {
	type AgentRegistration,
	type IdentityCredential,
	materialHandle,
} from "./registration.js";
import { parseTokenGrant } from "./token-response.js";
import {
	type HttpsUrl,
	type Instant,
	parseInstant,
	type RegistrationRef,
	type Scope,
	type SessionBinding,
	scopesSubsetOf,
	sessionBindingsMatch,
} from "./types.js";

// domain-view: refs-only wire form is AgentAccessTokenRecord in data-models/auth_md.proto.
export interface AgentAccessToken {
	readonly registrationRef: RegistrationRef;
	readonly accessToken: SensitiveRef<"access-token">;
	readonly tokenType: "Bearer";
	readonly scopes: readonly Scope[];
	readonly binding: SessionBinding;
	readonly issuedAt: Instant;
	readonly expiresAt: Instant;
	readonly issuer: HttpsUrl;
}

export async function exchangeAgentAccessToken(options: {
	readonly port: HttpPort;
	readonly discovery: AuthMdDiscovery;
	readonly registration: AgentRegistration;
	readonly credential?: IdentityCredential;
	readonly principal?: ClaimedAgentPrincipal;
	readonly now?: () => Date;
}): Promise<AgentAccessToken> {
	const { registration, discovery } = options;
	const credential = options.credential ?? registration.credential;
	const now = (options.now ?? (() => new Date()))();
	if (Date.parse(credential.expiresAt) <= now.getTime())
		throw authMdError(
			"AUTHMD_ASSERTION_INVALID",
			"the identity assertion has expired; register again",
			{ registrationRef: registration.registrationRef },
		);
	if (
		new URL(registration.binding.service).origin !==
		new URL(discovery.metadata.resource).origin
	)
		throw authMdError(
			"AUTHMD_ASSERTION_INVALID",
			"agent registration belongs to another resource",
		);
	if (
		options.principal &&
		(options.principal.registrationRef !== registration.registrationRef ||
			!sessionBindingsMatch(options.principal.binding, registration.binding))
	)
		throw authMdError(
			"AUTHMD_ASSERTION_INVALID",
			"claimed principal differs from the registered session binding",
		);
	const allowedScopes =
		options.principal?.postClaimScopes ?? registration.preClaimScopes;
	const authorizationServer = discovery.authorizationServer;
	assertGrantTypeSupported(authorizationServer, JWT_BEARER_GRANT_TYPE);

	const outcome = await requestJsonOutcome(
		options.port,
		authorizationServer.tokenEndpoint,
		{
			method: "POST",
			rejectRedirects: true,
			formBody: {
				grant_type: JWT_BEARER_GRANT_TYPE,
				assertion: discloseSensitive(credential.identityAssertion),
				resource: discovery.metadata.resource,
			},
		},
	);
	if (!outcome.ok)
		throw authMdError(
			outcome.error === "invalid_grant"
				? "AUTHMD_REVOKED"
				: "AUTHMD_ASSERTION_INVALID",
			`the token endpoint refused the identity assertion with ${outcome.error}`,
			{ registrationRef: registration.registrationRef, error: outcome.error },
		);
	const grant = parseTokenGrant(
		authMdJsonObject(outcome.body, "token response"),
		allowedScopes,
	);
	if (!scopesSubsetOf(grant.scopes, allowedScopes))
		throw authMdError(
			"AUTHMD_SCOPE_WIDENING_DENIED",
			"token response widened the registered scopes",
			{ granted: grant.scopes.join(" "), allowed: allowedScopes.join(" ") },
		);
	const issuedAt = parseInstant(now.toISOString());
	return Object.freeze({
		registrationRef: registration.registrationRef,
		accessToken: createSensitive(
			"access-token",
			grant.accessToken,
			materialHandle(
				registration.registrationRef,
				issuedAt,
				authorizationServer.issuer,
				grant.accessToken,
			),
		),
		tokenType: "Bearer",
		scopes: grant.scopes,
		binding: registration.binding,
		issuedAt,
		expiresAt: parseInstant(
			new Date(now.getTime() + grant.expiresInSeconds * 1000).toISOString(),
		),
		issuer: authorizationServer.issuer,
	});
}

export async function revokeAgentAccessToken(options: {
	readonly port: HttpPort;
	readonly discovery: AuthMdDiscovery;
	readonly accessToken: SensitiveRef<"access-token">;
}): Promise<void> {
	const endpoint = options.discovery.authorizationServer.revocationEndpoint;
	if (endpoint === undefined)
		throw authMdError(
			"AUTHMD_REGISTRATION_UNSUPPORTED",
			"authorization server metadata advertises no revocation_endpoint",
		);
	await requestBounded(options.port, endpoint, {
		method: "POST",
		accept: "application/json",
		rejectRedirects: true,
		formBody: {
			token: discloseSensitive(options.accessToken),
			token_type_hint: "access_token",
		},
	});
}
