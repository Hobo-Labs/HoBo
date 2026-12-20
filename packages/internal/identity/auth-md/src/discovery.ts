import { createHash } from "node:crypto";

import { authMdError } from "./errors.js";
import type { HttpPort } from "./http.js";
import { requestBounded, requestJson } from "./http.js";
import {
	type AuthMdJsonValue,
	authMdJsonObject,
	authMdJsonString,
	isAuthMdJsonObject,
} from "./json.js";
import type { HttpsUrl, Scope } from "./types.js";
import { parseHttpsUrl, parseScopes } from "./types.js";

// public-contract: the well-known path is fixed by OAuth Protected Resource Metadata; callers assert against it.
export const PROTECTED_RESOURCE_METADATA_PATH =
	"/.well-known/oauth-protected-resource";
export const AUTHORIZATION_SERVER_METADATA_PATH =
	"/.well-known/oauth-authorization-server";
// public-contract: the auth.md companion path is fixed by the auth.md convention.
export const AUTH_MD_PATH = "/auth.md";
export const JWT_BEARER_GRANT_TYPE =
	"urn:ietf:params:oauth:grant-type:jwt-bearer";
export const CLAIM_GRANT_TYPE = "urn:workos:agent-auth:grant-type:claim";

// domain-view: parsed derived type; wire form is ProtectedResourceMetadataRecord in data-models/auth_md.proto.
export interface ProtectedResourceMetadata {
	readonly resource: HttpsUrl;
	readonly resourceName?: string;
	readonly authorizationServers: readonly HttpsUrl[];
	readonly scopesSupported: readonly Scope[];
	readonly bearerMethodsSupported: readonly string[];
}

// domain-view:
export interface AgentAuthMetadata {
	readonly skill?: HttpsUrl;
	readonly identityEndpoint: HttpsUrl;
	readonly claimEndpoint?: HttpsUrl;
	readonly identityTypesSupported?: readonly string[];
}

// domain-view:
export interface AuthorizationServerMetadata {
	readonly issuer: HttpsUrl;
	readonly tokenEndpoint: HttpsUrl;
	readonly revocationEndpoint?: HttpsUrl;
	readonly grantTypesSupported?: readonly string[];
	readonly agentAuth?: AgentAuthMetadata;
}

// domain-view: parsed derived type; wire form is AuthMdDocumentRecord in data-models/auth_md.proto.
export interface AuthMdDocument {
	readonly url: HttpsUrl;
	readonly declaredScopes: readonly Scope[];
	readonly declaresAnonymousRegistration: boolean;
	readonly sha256: string;
}

// domain-view: parsed derived type; wire form is MetadataProseConflictRecord in data-models/auth_md.proto.
export interface MetadataProseConflict {
	readonly field: "scopesSupported" | "anonymousRegistration";
	readonly metadataValue: string;
	readonly documentValue: string;
	readonly authority: "metadata";
}

export interface AuthMdDiscovery {
	readonly metadata: ProtectedResourceMetadata;
	readonly authorizationServer: AuthorizationServerMetadata;
	readonly document?: AuthMdDocument;
	readonly conflicts: readonly MetadataProseConflict[];
	readonly effectiveScopes: readonly Scope[];
	readonly anonymousRegistrationSupported: boolean;
	readonly identityEndpoint?: HttpsUrl;
}

export interface DiscoveryOptions {
	readonly port: HttpPort;
	readonly resource: string;
	readonly metadataUrl?: string;
	readonly includeDocument?: boolean;
}

export function protectedResourceMetadataUrl(resource: string): HttpsUrl {
	const base = new URL(parseHttpsUrl(resource, "resource"));
	return parseHttpsUrl(
		new URL(PROTECTED_RESOURCE_METADATA_PATH, base.origin).toString(),
		"metadataUrl",
	);
}

export function authorizationServerMetadataUrl(issuer: string): HttpsUrl {
	const issuerUrl = new URL(parseHttpsUrl(issuer, "issuer"));
	const path = issuerUrl.pathname.replace(/\/$/u, "");
	return parseHttpsUrl(
		new URL(
			`${AUTHORIZATION_SERVER_METADATA_PATH}${path}`,
			issuerUrl.origin,
		).toString(),
		"authorizationServerMetadataUrl",
	);
}

export function authMdDocumentUrl(resource: string): HttpsUrl {
	const base = new URL(parseHttpsUrl(resource, "resource"));
	return parseHttpsUrl(
		new URL(AUTH_MD_PATH, base.origin).toString(),
		"authMdUrl",
	);
}

function parseStrings(
	value: AuthMdJsonValue | undefined,
	field: string,
): readonly string[] {
	if (value === undefined) return Object.freeze([]);
	if (!Array.isArray(value))
		throw authMdError("AUTHMD_METADATA_INVALID", `${field} must be an array`, {
			field,
		});
	return Object.freeze(
		value.map((entry, index) => {
			if (!authMdJsonString(entry) || entry.length === 0)
				throw authMdError(
					"AUTHMD_METADATA_INVALID",
					`${field}[${index}] must be a non-empty string`,
					{ field },
				);
			return entry;
		}),
	);
}

export function parseProtectedResourceMetadata<T>(
	raw: T,
): ProtectedResourceMetadata {
	const record = authMdJsonObject(raw, "protected resource metadata");
	if (
		record.authorization_servers !== undefined &&
		!Array.isArray(record.authorization_servers)
	)
		throw authMdError(
			"AUTHMD_METADATA_INVALID",
			"authorization_servers must be an array",
			{ field: "authorization_servers" },
		);
	const authorizationServers = Object.freeze(
		(record.authorization_servers ?? []).map((entry) =>
			parseHttpsUrl(entry, "authorization_servers[]"),
		),
	);
	if (authorizationServers.length === 0)
		throw authMdError(
			"AUTHMD_METADATA_INVALID",
			"protected resource metadata must list at least one authorization server",
			{ field: "authorization_servers" },
		);
	const metadata: ProtectedResourceMetadata = {
		resource: parseHttpsUrl(record.resource, "resource"),
		authorizationServers,
		scopesSupported: parseScopes(record.scopes_supported, "scopes_supported"),
		bearerMethodsSupported: parseStrings(
			record.bearer_methods_supported,
			"bearer_methods_supported",
		),
	};
	if (authMdJsonString(record.resource_name) && record.resource_name !== "")
		Object.assign(metadata, { resourceName: record.resource_name });
	return Object.freeze(metadata);
}

function onIssuerOrigin(
	issuer: HttpsUrl,
	value: AuthMdJsonValue | undefined,
	field: string,
): HttpsUrl {
	const url = parseHttpsUrl(value, field);
	if (new URL(url).origin !== new URL(issuer).origin)
		throw authMdError(
			"AUTHMD_METADATA_INVALID",
			`${field} must remain on the authorization server's issuer origin`,
			{ field },
		);
	return url;
}

function parseAgentAuth(
	issuer: HttpsUrl,
	raw: AuthMdJsonValue,
): AgentAuthMetadata {
	if (!isAuthMdJsonObject(raw))
		throw authMdError(
			"AUTHMD_METADATA_INVALID",
			"agent_auth must be an object",
			{
				field: "agent_auth",
			},
		);
	const agentAuth: AgentAuthMetadata = {
		identityEndpoint: onIssuerOrigin(
			issuer,
			raw.identity_endpoint,
			"agent_auth.identity_endpoint",
		),
	};
	if (raw.skill !== undefined)
		Object.assign(agentAuth, {
			skill: parseHttpsUrl(raw.skill, "agent_auth.skill"),
		});
	if (raw.claim_endpoint !== undefined)
		Object.assign(agentAuth, {
			claimEndpoint: onIssuerOrigin(
				issuer,
				raw.claim_endpoint,
				"agent_auth.claim_endpoint",
			),
		});
	if (raw.identity_types_supported !== undefined)
		Object.assign(agentAuth, {
			identityTypesSupported: parseStrings(
				raw.identity_types_supported,
				"agent_auth.identity_types_supported",
			),
		});
	return Object.freeze(agentAuth);
}

export function parseAuthorizationServerMetadata<T>(
	raw: T,
	expectedIssuer: HttpsUrl,
): AuthorizationServerMetadata {
	const record = authMdJsonObject(raw, "authorization server metadata");
	const issuer = parseHttpsUrl(record.issuer, "issuer");
	if (issuer !== expectedIssuer)
		throw authMdError(
			"AUTHMD_METADATA_INVALID",
			"authorization server metadata issuer does not match the protected resource",
			{ issuer, expected: expectedIssuer },
		);
	const metadata: AuthorizationServerMetadata = {
		issuer,
		tokenEndpoint: onIssuerOrigin(
			issuer,
			record.token_endpoint,
			"token_endpoint",
		),
	};
	if (record.revocation_endpoint !== undefined)
		Object.assign(metadata, {
			revocationEndpoint: onIssuerOrigin(
				issuer,
				record.revocation_endpoint,
				"revocation_endpoint",
			),
		});
	if (record.grant_types_supported !== undefined)
		Object.assign(metadata, {
			grantTypesSupported: parseStrings(
				record.grant_types_supported,
				"grant_types_supported",
			),
		});
	if (record.agent_auth !== undefined)
		Object.assign(metadata, {
			agentAuth: parseAgentAuth(issuer, record.agent_auth),
		});
	return Object.freeze(metadata);
}

export function assertGrantTypeSupported(
	authorizationServer: AuthorizationServerMetadata,
	grantType: string,
): void {
	const supported = authorizationServer.grantTypesSupported;
	if (supported !== undefined && !supported.includes(grantType))
		throw authMdError(
			"AUTHMD_REGISTRATION_UNSUPPORTED",
			`authorization server does not advertise the ${grantType} grant`,
			{ grantType },
		);
}

const SCOPE_BULLET_PATTERN = /^[-*]\s+`([^`]+)`/u;
const ANONYMOUS_SUPPORTED_PATTERN = /anonymous\s+(?:agent\s+)?registration/iu;
const ANONYMOUS_DENIED_PATTERN =
	/anonymous\s+(?:agent\s+)?registration\s+(?:is\s+)?(?:not\s+supported|unsupported|disabled)/iu;

export function parseAuthMdDocument(
	text: string,
	url: HttpsUrl,
): AuthMdDocument {
	const declared: string[] = [];
	for (const line of text.split(/\r?\n/u)) {
		const match = line.trim().match(SCOPE_BULLET_PATTERN);
		if (match?.[1] !== undefined) declared.push(match[1]);
	}
	return Object.freeze({
		url,
		declaredScopes: parseScopes(declared, "authMdScopes"),
		declaresAnonymousRegistration:
			ANONYMOUS_SUPPORTED_PATTERN.test(text) &&
			!ANONYMOUS_DENIED_PATTERN.test(text),
		sha256: createHash("sha256").update(text, "utf8").digest("hex"),
	});
}

function anonymousIdentityEndpoint(
	authorizationServer: AuthorizationServerMetadata,
): HttpsUrl | undefined {
	const agentAuth = authorizationServer.agentAuth;
	if (agentAuth === undefined) return undefined;
	const types = agentAuth.identityTypesSupported;
	if (types !== undefined && !types.includes("anonymous")) return undefined;
	return agentAuth.identityEndpoint;
}

export function reconcileDiscovery(
	metadata: ProtectedResourceMetadata,
	authorizationServer: AuthorizationServerMetadata,
	document?: AuthMdDocument,
): AuthMdDiscovery {
	const identityEndpoint = anonymousIdentityEndpoint(authorizationServer);
	const conflicts: MetadataProseConflict[] = [];
	if (document !== undefined) {
		const metadataScopes = [...metadata.scopesSupported].sort();
		const documentScopes = [...document.declaredScopes].sort();
		if (metadataScopes.join(" ") !== documentScopes.join(" "))
			conflicts.push({
				field: "scopesSupported",
				metadataValue: metadataScopes.join(" "),
				documentValue: documentScopes.join(" "),
				authority: "metadata",
			});
		const metadataSupportsRegistration = identityEndpoint !== undefined;
		if (document.declaresAnonymousRegistration !== metadataSupportsRegistration)
			conflicts.push({
				field: "anonymousRegistration",
				metadataValue: String(metadataSupportsRegistration),
				documentValue: String(document.declaresAnonymousRegistration),
				authority: "metadata",
			});
	}
	const discovery: AuthMdDiscovery = {
		metadata,
		authorizationServer,
		conflicts: Object.freeze(conflicts),
		effectiveScopes: metadata.scopesSupported,
		anonymousRegistrationSupported: identityEndpoint !== undefined,
	};
	if (document !== undefined) Object.assign(discovery, { document });
	if (identityEndpoint !== undefined)
		Object.assign(discovery, { identityEndpoint });
	return Object.freeze(discovery);
}

export async function discoverAuthMd(
	options: DiscoveryOptions,
): Promise<AuthMdDiscovery> {
	const metadataUrl =
		options.metadataUrl === undefined
			? protectedResourceMetadataUrl(options.resource)
			: parseHttpsUrl(options.metadataUrl, "metadataUrl");
	if (
		new URL(metadataUrl).origin !==
		new URL(parseHttpsUrl(options.resource, "resource")).origin
	)
		throw authMdError(
			"AUTHMD_METADATA_INVALID",
			"protected-resource metadata must remain on the selected resource origin",
		);
	const metadata = parseProtectedResourceMetadata(
		await requestJson(options.port, metadataUrl),
	);
	if (new URL(metadata.resource).origin !== new URL(options.resource).origin)
		throw authMdError(
			"AUTHMD_METADATA_INVALID",
			"metadata resource differs from the selected resource origin",
		);
	const issuer = metadata.authorizationServers[0];
	if (issuer === undefined)
		throw authMdError(
			"AUTHMD_METADATA_INVALID",
			"resource advertises no authorization server",
		);
	const authorizationServer = parseAuthorizationServerMetadata(
		await requestJson(options.port, authorizationServerMetadataUrl(issuer)),
		issuer,
	);

	if (options.includeDocument === false)
		return reconcileDiscovery(metadata, authorizationServer);

	const documentUrl =
		authorizationServer.agentAuth?.skill ?? authMdDocumentUrl(options.resource);
	try {
		const response = await requestBounded(options.port, documentUrl, {
			accept: "text/markdown, text/plain",
		});
		return reconcileDiscovery(
			metadata,
			authorizationServer,
			parseAuthMdDocument(response.body, response.url),
		);
	} catch {
		return reconcileDiscovery(metadata, authorizationServer);
	}
}
