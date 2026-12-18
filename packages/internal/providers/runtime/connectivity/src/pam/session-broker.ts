/**
 * Secretless session material mint/verify for PAM sessions.
 * Audience-bound, short-lived, HMAC or ES256 — same discipline as JWT-SVID.
 */

import {
	createHash,
	createHmac,
	createPublicKey,
	sign as cryptoSign,
	generateKeyPairSync,
	type KeyObject,
	randomBytes,
} from "node:crypto";
import {
	type JsonWebKeySet,
	TOKEN_REFUSAL_REASONS,
	type TokenRefusalReason,
	verifyJws,
} from "@hobo/fleet-core/keys";
import { ISOLATION_CLASSES, type IsolationClass } from "@hobo/fleet-network";
import {
	isJsonNumber,
	isJsonString,
	type JsonObject,
	type JsonValue,
} from "@hobo/fleet-network/json";
import type { PamKind } from "./types.js";

const PAM_KINDS: readonly PamKind[] = [
	"native",
	"teleport",
	"boundary",
	"jumpserver",
];

export type SessionClaims = Readonly<{
	sid: string;
	sub: string;
	tgt: string;
	env: IsolationClass;
	kind: PamKind;
	iat: number;
	exp: number;
	jti: string;
	station: string;
}>;

function b64url(data: Buffer | string): string {
	const buf = isJsonString(data) ? Buffer.from(data, "utf8") : data;
	return buf
		.toString("base64")
		.replace(/=/g, "")
		.replace(/\+/g, "-")
		.replace(/\//g, "_");
}

function b64urlJson(value: JsonValue): string {
	return b64url(JSON.stringify(value));
}

const HMAC_KID = "pam-hs256";
const ES256_KID = "pam-es256";

function sessionKeySet(keys: SessionBrokerKeys): JsonWebKeySet {
	const hmac = {
		kty: "oct",
		k: b64url(keys.hmacSecret),
		kid: HMAC_KID,
		alg: "HS256",
		use: "sig",
	};
	if (!keys.privateKey) return { keys: [hmac] };
	const publicJwk = createPublicKey(keys.privateKey).export({ format: "jwk" });
	return {
		keys: [hmac, { ...publicJwk, kid: ES256_KID, alg: "ES256", use: "sig" }],
	};
}

const REFUSAL_CODES = {
	malformed: "malformed",
	algorithm: "unsupported-alg",
	kid: "bad-signature",
	key: "bad-signature",
	signature: "bad-signature",
	issuer: "bad-signature",
	audience: "bad-signature",
	expired: "expired",
	premature: "expired",
} satisfies Record<TokenRefusalReason, string>;

function isTokenRefusalReason(
	value: JsonValue | undefined,
): value is TokenRefusalReason {
	return TOKEN_REFUSAL_REASONS.some((reason) => reason === value);
}

function parseSessionClaims(payload: JsonObject): SessionClaims | null {
	const { sid, sub, tgt, env, kind, iat, exp, jti, station } = payload;
	const environment = ISOLATION_CLASSES.find((cls) => cls === env);
	const pamKind = PAM_KINDS.find((k) => k === kind);
	if (
		!isJsonString(sid) ||
		!isJsonString(sub) ||
		!isJsonString(tgt) ||
		!isJsonString(jti) ||
		!isJsonString(station) ||
		!isJsonNumber(iat) ||
		!isJsonNumber(exp) ||
		environment === undefined ||
		pamKind === undefined
	) {
		return null;
	}
	return Object.freeze({
		sid,
		sub,
		tgt,
		env: environment,
		kind: pamKind,
		iat,
		exp,
		jti,
		station,
	});
}

export type SessionBrokerKeys = Readonly<{
	/** HMAC secret for HS256 session tokens. */
	hmacSecret: string;
	/** Optional ES256 private key for cert-style protocols. */
	privateKey?: KeyObject;
}>;

export function createSessionBrokerKeys(input?: {
	readonly hmacSecret?: string;
	readonly useEs256?: boolean;
}): SessionBrokerKeys {
	const hmacSecret =
		input?.hmacSecret ??
		createHash("sha256").update(randomBytes(32)).digest("hex");
	if (input?.useEs256) {
		const { privateKey } = generateKeyPairSync("ec", {
			namedCurve: "P-256",
		});
		return Object.freeze({ hmacSecret, privateKey });
	}
	return Object.freeze({ hmacSecret });
}

export function mintSessionToken(input: {
	readonly claims: Omit<SessionClaims, "jti" | "iat" | "exp"> & {
		readonly ttlSeconds: number;
		readonly now?: number;
	};
	readonly keys: SessionBrokerKeys;
}) {
	const now = input.claims.now ?? Math.floor(Date.now() / 1000);
	const claims: SessionClaims = Object.freeze({
		sid: input.claims.sid,
		sub: input.claims.sub,
		tgt: input.claims.tgt,
		env: input.claims.env,
		kind: input.claims.kind,
		station: input.claims.station,
		iat: now,
		exp: now + input.claims.ttlSeconds,
		jti: randomBytes(12).toString("hex"),
	});

	if (input.keys.privateKey) {
		const header = { alg: "ES256", kid: ES256_KID, typ: "PAM+JWT" };
		const signingInput = `${b64urlJson(header)}.${b64urlJson(claims)}`;
		const sig = cryptoSign("SHA256", Buffer.from(signingInput, "utf8"), {
			key: input.keys.privateKey,
			dsaEncoding: "ieee-p1363",
		});
		const token = `${signingInput}.${b64url(sig)}`;
		return {
			token,
			claims,
			credentialRef: `tokenref://pam/${claims.kind}/${claims.sid}`,
		};
	}

	const header = { alg: "HS256", kid: HMAC_KID, typ: "PAM+JWT" };
	const signingInput = `${b64urlJson(header)}.${b64urlJson(claims)}`;
	const sig = createHmac("sha256", input.keys.hmacSecret)
		.update(signingInput)
		.digest("base64url");
	const token = `${signingInput}.${sig}`;
	return {
		token,
		claims,
		credentialRef: `tokenref://pam/${claims.kind}/${claims.sid}`,
	};
}

export function verifySessionToken(input: {
	readonly token: string;
	readonly keys: SessionBrokerKeys;
	readonly now?: number;
	readonly expectedEnv?: IsolationClass;
	readonly expectedSubject?: string;
}):
	| { ok: true; claims: SessionClaims }
	| { ok: false; code: string; reason: string } {
	const verified = verifyJws(input.token, sessionKeySet(input.keys), {
		algorithms: ["HS256", "ES256"],
	});
	if (!verified.ok) {
		const reason = verified.error.detail?.reason;
		const code = isTokenRefusalReason(reason)
			? REFUSAL_CODES[reason]
			: "verify-error";
		return {
			ok: false,
			code,
			reason: `session token ${verified.error.message}`,
		};
	}
	const claims = parseSessionClaims(verified.value.payload);
	if (!claims) {
		return { ok: false, code: "malformed", reason: "session token malformed" };
	}
	const now = input.now ?? Math.floor(Date.now() / 1000);
	if (claims.exp < now) {
		return { ok: false, code: "expired", reason: "session token expired" };
	}
	if (input.expectedEnv && claims.env !== input.expectedEnv) {
		return {
			ok: false,
			code: "env-mismatch",
			reason: "session env does not match gateway",
		};
	}
	if (input.expectedSubject && claims.sub !== input.expectedSubject) {
		return {
			ok: false,
			code: "subject-mismatch",
			reason: "session subject mismatch",
		};
	}
	return { ok: true, claims };
}

/** Protocol-specific framing of the same secretless session material. */
export function frameSessionProtocol(
	kind: PamKind,
): "ssh-cert" | "boundary-authz" | "jumpserver-token" | "hobo-svid" {
	switch (kind) {
		case "teleport":
			return "ssh-cert";
		case "boundary":
			return "boundary-authz";
		case "jumpserver":
			return "jumpserver-token";
		default:
			return "hobo-svid";
	}
}
