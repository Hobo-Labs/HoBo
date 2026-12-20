import { authMdError } from "./errors.js";
import { type AuthMdJsonObject, authMdJsonString } from "./json.js";
import { parseScopes, type Scope } from "./types.js";

export interface TokenGrant {
	readonly accessToken: string;
	readonly expiresInSeconds: number;
	readonly scopes: readonly Scope[];
}

export function parseTokenGrant(
	record: AuthMdJsonObject,
	scopesWhenOmitted: readonly Scope[],
): TokenGrant {
	const accessToken = record.access_token;
	if (
		!authMdJsonString(accessToken) ||
		accessToken.length === 0 ||
		!authMdJsonString(record.token_type) ||
		record.token_type.toLowerCase() !== "bearer"
	)
		throw authMdError(
			"AUTHMD_ASSERTION_INVALID",
			"token response did not carry a bearer access token",
		);
	const expiresIn = record.expires_in;
	if (!Number.isSafeInteger(expiresIn) || Number(expiresIn) <= 0)
		throw authMdError(
			"AUTHMD_ASSERTION_INVALID",
			"token response must declare a positive expires_in",
		);
	const scope = record.scope;
	if (scope !== undefined && !authMdJsonString(scope))
		throw authMdError(
			"AUTHMD_METADATA_INVALID",
			"token response scope must be a space-separated string",
		);
	return Object.freeze({
		accessToken,
		expiresInSeconds: Number(expiresIn),
		scopes:
			scope === undefined
				? scopesWhenOmitted
				: parseScopes(scope.split(/\s+/u).filter(Boolean), "scope"),
	});
}
