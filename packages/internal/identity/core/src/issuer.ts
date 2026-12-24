import { createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import { type TokenRefusalReason, verifyJwt } from "@hobo/fleet-core/keys";
import type { JsonObject } from "./json.js";

// public-contract: the JWS algorithm every issued JWT-SVID names; verifiers pin it.
export const JWT_ALGORITHM = "RS256";

export type KmsLike = Readonly<{
	hasKey(kid: string): boolean;
	generateRsaKey(kid: string): void;
	sign(kid: string, payload: string): Buffer;
	publicJwk(kid: string): JsonObject;
	keyIds?(): readonly string[];
	activeKeyId?(): string;
}>;

export function createInMemoryKms(): KmsLike {
	const keys = new Map<
		string,
		{ privateKey: KeyObject; publicKey: KeyObject }
	>();

	return {
		hasKey(kid: string) {
			return keys.has(kid);
		},
		generateRsaKey(kid: string) {
			if (keys.has(kid)) {
				throw new Error(`KMS key already exists: ${kid}`);
			}
			const { privateKey, publicKey } = generateKeyPairSync("rsa", {
				modulusLength: 2048,
			});
			keys.set(kid, { privateKey, publicKey });
		},
		sign(kid: string, payload: string) {
			const key = keys.get(kid);
			if (!key) {
				throw new Error(`unknown KMS key: ${kid}`);
			}
			return createSign("RSA-SHA256")
				.update(payload)
				.end()
				.sign(key.privateKey);
		},
		publicJwk(kid: string) {
			const key = keys.get(kid);
			if (!key) {
				throw new Error(`unknown KMS key: ${kid}`);
			}
			return {
				...key.publicKey.export({ format: "jwk" }),
				kid,
				alg: JWT_ALGORITHM,
				use: "sig",
			};
		},
	};
}

export interface JsonWebKeySet {
	readonly keys: JsonObject[];
}

export type OidcDiscovery = Readonly<{
	issuer: string;
	jwks_uri: string;
	id_token_signing_alg_values_supported: readonly string[];
	response_types_supported: readonly string[];
	subject_types_supported: readonly string[];
}>;

export type JwtSvidClaims = Readonly<{
	sub: string;
	aud: string | readonly string[];
	tenant: string;
	parentPrincipal: Readonly<{ kind: string; id: string }>;
	codeVersion: Readonly<{ digest: string; version: string }>;
	scope: readonly Readonly<{
		port: string;
		resource: string;
		verbs: readonly string[];
	}>[];
	exp: number;
	nbf: number;
	iat: number;
	iss?: string;
	jti?: string;
}>;

export class JwtSvidIssuer {
	readonly issuerUrl: string;
	readonly kms: KmsLike;
	readonly activeKeyId: string;
	readonly jwksKeyIds: readonly string[];

	constructor(options: {
		issuerUrl: string;
		kms: KmsLike;
		activeKeyId: string;
		jwksKeyIds: readonly string[];
	}) {
		this.issuerUrl = options.issuerUrl;
		this.kms = options.kms;
		this.activeKeyId = options.activeKeyId;
		this.jwksKeyIds = options.jwksKeyIds;
	}

	discovery(): OidcDiscovery {
		return {
			issuer: this.issuerUrl,
			jwks_uri: `${this.issuerUrl}/.well-known/jwks.json`,
			id_token_signing_alg_values_supported: [JWT_ALGORITHM],
			response_types_supported: ["id_token"],
			subject_types_supported: ["public"],
		};
	}

	jwks(): JsonWebKeySet {
		return {
			keys: this.jwksKeyIds
				.filter((kid) => this.kms.hasKey(kid))
				.map((kid) => this.kms.publicJwk(kid)),
		};
	}

	async signJwtSvid(claims: JwtSvidClaims): Promise<string> {
		const header = { alg: JWT_ALGORITHM, kid: this.activeKeyId, typ: "JWT" };
		const payload = { ...claims, iss: this.issuerUrl };
		const signingInput = `${toBase64UrlJson(header)}.${toBase64UrlJson(payload)}`;
		const signature = this.kms.sign(this.activeKeyId, signingInput);
		return `${signingInput}.${toBase64Url(signature)}`;
	}

	rotateSigningKey(nextKeyId: string): JwtSvidIssuer {
		this.kms.generateRsaKey(nextKeyId);
		return new JwtSvidIssuer({
			issuerUrl: this.issuerUrl,
			kms: this.kms,
			activeKeyId: nextKeyId,
			jwksKeyIds: [...new Set([...this.jwksKeyIds, nextKeyId])],
		});
	}
}

const REFUSALS = {
	malformed: "JWT must be a compact JWS",
	algorithm: "unsupported alg",
	kid: "JWKS does not contain the JWT kid",
	key: "JWKS key does not serve the JWT alg",
	signature: "JWT signature verification failed",
	issuer: "issuer mismatch",
	audience: "audience mismatch",
	expired: "JWT is expired",
	premature: "JWT is not yet valid",
} satisfies Readonly<Record<TokenRefusalReason, string>>;

function refusalFor(reason: string | undefined): string {
	const known = Object.entries(REFUSALS).find(([name]) => name === reason);
	return known?.[1] ?? "JWT verification failed";
}

export async function verifyJwtWithJwks(
	token: string,
	jwks: Readonly<{ keys: JsonObject[] }>,
	options: {
		issuer: string;
		audience: string;
		now: number;
		requireNotBefore?: boolean;
	},
): Promise<{
	header: JsonObject;
	claims: JsonObject;
}> {
	const verified = verifyJwt(token, jwks, {
		algorithms: [JWT_ALGORITHM],
		issuer: options.issuer,
		audience: options.audience,
		now: () => options.now * 1000,
		requireNotBefore: options.requireNotBefore ?? true,
	});
	if ("error" in verified)
		throw new Error(refusalFor(verified.error.detail?.reason));
	return { header: verified.value.header, claims: verified.value.payload };
}

function toBase64UrlJson<T>(value: T): string {
	return toBase64Url(Buffer.from(JSON.stringify(value)));
}

function toBase64Url(value: Buffer): string {
	return Buffer.from(value).toString("base64url");
}
