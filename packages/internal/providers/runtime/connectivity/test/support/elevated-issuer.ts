import { generateKeyPairSync, sign } from "node:crypto";
import { verifyJwt } from "@hobo/fleet-core/keys";
import type {
	ElevatedCapabilityIssuer,
	ElevatedCapabilityVerifier,
	ElevatedSvidClaims,
} from "../../src/index.js";

export type TestElevatedIssuer = ElevatedCapabilityIssuer &
	Readonly<{ verify: ElevatedCapabilityVerifier }>;

const KID = "test#1";

const encode = (value: ElevatedSvidClaims | Readonly<Record<string, string>>) =>
	Buffer.from(JSON.stringify(value)).toString("base64url");

export function createTestElevatedIssuer(
	issuerUrl = "https://identity.test",
): TestElevatedIssuer {
	const { privateKey, publicKey } = generateKeyPairSync("ed25519");
	const jwks = {
		keys: [
			{
				...publicKey.export({ format: "jwk" }),
				kid: KID,
				alg: "EdDSA",
				use: "sig",
			},
		],
	};
	return {
		issuerUrl,
		async signJwtSvid(claims: ElevatedSvidClaims) {
			const input = `${encode({ alg: "EdDSA", kid: KID, typ: "JWT" })}.${encode({ ...claims, iss: issuerUrl })}`;
			return `${input}.${sign(null, Buffer.from(input), privateKey).toString("base64url")}`;
		},
		async verify(token, options) {
			const verified = verifyJwt(token, jwks, {
				algorithms: ["EdDSA"],
				issuer: options.issuer,
				audience: options.audience,
				now: () => options.now * 1000,
			});
			if (!verified.ok)
				throw new Error(`JWT ${verified.error.message.replace(/^the /u, "")}`);
			return { claims: verified.value.payload };
		},
	};
}
