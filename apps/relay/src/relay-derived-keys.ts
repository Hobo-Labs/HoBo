import { createPrivateKey, hkdfSync } from "node:crypto";

export const RELAY_DERIVED_KEY_SALT = "hobo-ci/relay-root/v1";

export const RELAY_DERIVED_KEYS = Object.freeze([
	"HOBO_CI_SESSION_KEY",
	"HOBO_CI_SANDBOX_PROXY_TOKEN_KEY",
	"CRON_SECRET",
] as const);

export type RelayDerivedKey = (typeof RELAY_DERIVED_KEYS)[number];

export function deriveRelayKey(
	privateKeyPem: string,
	name: RelayDerivedKey,
): string {
	const der = createPrivateKey(privateKeyPem).export({
		type: "pkcs8",
		format: "der",
	});
	try {
		return Buffer.from(
			hkdfSync(
				"sha256",
				der,
				Buffer.from(RELAY_DERIVED_KEY_SALT, "utf8"),
				Buffer.from(name, "utf8"),
				32,
			),
		).toString("base64url");
	} finally {
		der.fill(0);
	}
}

export function withDerivedRelayKeys(
	entries: Readonly<Record<string, string>>,
) {
	const pem = entries.HOBO_CI_GITHUB_APP_PRIVATE_KEY;
	if (pem === undefined || pem === "") return entries;
	const out = { ...entries };
	for (const name of RELAY_DERIVED_KEYS) {
		if (out[name] !== undefined && out[name] !== "") continue;
		try {
			out[name] = deriveRelayKey(pem, name);
		} catch {
			return entries;
		}
	}
	return out;
}
