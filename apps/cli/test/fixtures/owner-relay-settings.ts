import { createHash } from "node:crypto";

export function relaySettings(origin: string) {
	const token = "test-owner-".padEnd(43, "z");
	return {
		HOBO_CI_PUBLIC_URL: origin,
		HOBO_CI_BOOTSTRAP_ACCOUNT_ID: "hobo-labs",
		HOBO_CI_BOOTSTRAP_TOKEN_SHA256: "f".repeat(64),
		HOBO_CI_ACCOUNT_TOKEN: token,
		HOBO_CI_CONTROL_TOKENS_JSON: JSON.stringify({
			tokens: [
				{
					accountId: "hobo-labs",
					installationIds: [10],
					tokenSha256: createHash("sha256").update(token).digest("hex"),
					scopes: ["policy:read"],
				},
			],
		}),
		HOBO_CI_CONFIG_JSON: JSON.stringify({
			accounts: [{ id: "hobo-labs", maxRuntimeMinutes: 5, startupMinutes: 1 }],
		}),
	};
}
