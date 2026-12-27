import { parseBitwardenApiKey } from "@hobo/ci";
import { createTrustedVault, type TrustedVault } from "@hobo-labs/core";
import { isJsonObject } from "./json.js";
import type { ClientRequest } from "./mcp-store-choice.js";
import { OwnerDeviceFailure } from "./owner-device-failure.js";

const pairs = [
	["BW_CLIENTID", "BW_CLIENTSECRET"],
	["BW_CLIENT_ID", "BW_CLIENT_SECRET"],
	["bw_client_id", "bw_client_secret"],
] as const;

export function takeOwnerBitwardenKey(env: NodeJS.ProcessEnv) {
	const held = createTrustedVault();
	try {
		const choices = pairs.filter(
			([id, secret]) => env[id] !== undefined || env[secret] !== undefined,
		);
		const pair = choices[0];
		if (!pair || choices.length !== 1) throw Error();
		const valid = parseBitwardenApiKey(env[pair[0]] ?? "", env[pair[1]] ?? "");
		held.put("BW_CLIENTID", valid.clientId);
		held.put("BW_CLIENTSECRET", valid.clientSecret);
	} catch {
		held.clear();
		throw new OwnerDeviceFailure("HOBO_OWNER_SIGN_IN");
	} finally {
		for (const [id, secret] of pairs) {
			delete env[id];
			delete env[secret];
		}
	}
	return {
		clear: () => held.clear(),
		async connect(
			settings: Readonly<Record<string, string | undefined>>,
			request: ClientRequest,
			vault: TrustedVault,
			assertCurrent: () => void,
		) {
			const region = settings.BWS_SERVER;
			const permitted = () =>
				settings.HOBO_SECRET_STORE === "bitwarden" &&
				settings.BWS_SERVER === region &&
				(region === "us" || region === "eu") &&
				!settings.BITWARDEN_SERVER_URL;
			assertCurrent();
			if (!permitted() || !held.has("BW_CLIENTSECRET"))
				throw new OwnerDeviceFailure("HOBO_OWNER_SCOPE_REFUSED");
			const site = region === "eu" ? "bitwarden.eu" : "bitwarden.com";
			const result = await request("elicitation/create", {
				mode: "form",
				message:
					"Use the personal API key you supplied on this managed host with " +
					site +
					" for this HoBo session? You will approve the login in Bitwarden. Only approve a matching fingerprint.",
				requestedSchema: {
					type: "object",
					properties: {
						useKey: {
							type: "boolean",
							title: `Use my supplied key with ${site}`,
						},
					},
					required: ["useKey"],
				},
			});
			assertCurrent();
			if (
				!isJsonObject(result) ||
				result.action !== "accept" ||
				!isJsonObject(result.content) ||
				result.content.useKey !== true
			)
				throw new OwnerDeviceFailure("HOBO_OWNER_CONSENT_DECLINED");
			if (!permitted())
				throw new OwnerDeviceFailure("HOBO_OWNER_SCOPE_REFUSED");
			const id = held.reveal("BW_CLIENTID"),
				secret = held.reveal("BW_CLIENTSECRET");
			if (!id || !secret)
				throw new OwnerDeviceFailure("HOBO_OWNER_SESSION_CLOSED");
			held.clear();
			vault.put("BW_CLIENTID", id);
			vault.put("BW_CLIENTSECRET", secret);
		},
	};
}
