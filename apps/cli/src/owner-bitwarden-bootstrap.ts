import { parseBitwardenApiKey, parseHttpsOrigin } from "@hobo/ci-cli";
import { createTrustedVault, type TrustedVault } from "@hobo-labs/core";
import { isJsonObject, isJsonString } from "./json.js";
import { type ClientRequest, storeFieldsSchema } from "./mcp-store-choice.js";
import {
	checkOwnerSignal,
	OwnerDeviceFailure,
} from "./owner-device-failure.js";

const pairs = [
	["BW_CLIENTID", "BW_CLIENTSECRET"],
	["BW_CLIENT_ID", "BW_CLIENT_SECRET"],
	["bw_client_id", "bw_client_secret"],
] as const;

async function reviewBitwarden(
	request: ClientRequest,
	signal: AbortSignal,
	remember: boolean,
	manual?: TrustedVault,
) {
	checkOwnerSignal(signal);
	const schema = storeFieldsSchema("bitwarden");
	const fields: unknown = schema.properties;
	if (!isJsonObject(fields) || !isJsonObject(fields.BWS_SERVER))
		throw new OwnerDeviceFailure("HOBO_OWNER_SCOPE_REFUSED");
	const supplied = manual === undefined;
	const field = remember ? "rememberBitwarden" : "useKey";
	const title = remember
		? supplied
			? "Use my supplied key and remember Bitwarden on this reader"
			: "Remember Bitwarden on this reader"
		: "Use my supplied Bitwarden key for this session";
	const result = await request("elicitation/create", {
		mode: "form",
		message: [
			supplied
				? "Your key stays on this host. Check the selected Bitwarden cloud."
				: "Connect Bitwarden to this private HoBo reader.",
			remember
				? "HoBo remembers this CI sign-in until you forget it or Bitwarden expires or revokes it."
				: "This sign-in lasts only for this session.",
			"Setup may create a machine account and a one-day token. Approve only a matching fingerprint. Review deployment separately.",
		].join(" "),
		requestedSchema: {
			type: "object",
			properties: {
				...(supplied
					? { BWS_SERVER: fields.BWS_SERVER }
					: {
							...fields,
							clientId: {
								type: "string",
								title: "Bitwarden client_id",
								minLength: 41,
								maxLength: 41,
							},
							clientSecret: {
								type: "string",
								title: "Bitwarden client_secret",
								minLength: 20,
								maxLength: 256,
							},
						}),
				[field]: { type: "boolean", title },
			},
			required: [
				"BWS_SERVER",
				field,
				...(supplied ? [] : ["clientId", "clientSecret"]),
			],
		},
	});
	checkOwnerSignal(signal);
	if (
		!isJsonObject(result) ||
		result.action !== "accept" ||
		!isJsonObject(result.content) ||
		result.content[field] !== true
	)
		throw new OwnerDeviceFailure("HOBO_OWNER_CONSENT_DECLINED");
	const { BWS_SERVER: region, BITWARDEN_SERVER_URL: url } = result.content;
	if (
		(region !== "us" && region !== "eu") ||
		(url !== undefined && (supplied || !isJsonString(url))) ||
		Object.keys(result.content).some(
			(name) =>
				![
					field,
					"BWS_SERVER",
					"BITWARDEN_SERVER_URL",
					...(manual ? ["clientId", "clientSecret"] : []),
				].includes(name),
		)
	)
		throw new OwnerDeviceFailure("HOBO_OWNER_SCOPE_REFUSED");
	try {
		const origin =
			url === undefined
				? undefined
				: parseHttpsOrigin("BITWARDEN_SERVER_URL", url);
		if (manual) {
			const { clientId, clientSecret } = result.content;
			if (
				!isJsonString(clientId) ||
				!isJsonString(clientSecret) ||
				clientSecret.length > 256
			)
				throw Error();
			const valid = parseBitwardenApiKey(clientId, clientSecret);
			manual.put("BW_CLIENTID", valid.clientId);
			manual.put("BW_CLIENTSECRET", valid.clientSecret);
		}
		return origin
			? { BWS_SERVER: region, BITWARDEN_SERVER_URL: origin }
			: { BWS_SERVER: region };
	} catch {
		throw new OwnerDeviceFailure("HOBO_OWNER_SIGN_IN");
	}
}

export function reviewNewReader(request: ClientRequest, signal: AbortSignal) {
	return bitwardenKey(createTrustedVault(), true).review(request, signal, true);
}

type Settings = Readonly<Record<string, string | undefined>>;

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
	return bitwardenKey(held, false);
}

function bitwardenKey(held: TrustedVault, manual: boolean) {
	const supply = (vault: TrustedVault) => {
		const id = held.reveal("BW_CLIENTID"),
			secret = held.reveal("BW_CLIENTSECRET");
		if (!id || !secret)
			throw new OwnerDeviceFailure("HOBO_OWNER_SESSION_CLOSED");
		held.clear();
		vault.put("BW_CLIENTID", id);
		vault.put("BW_CLIENTSECRET", secret);
	};
	let phase: "ready" | "reviewing" | "approved" | "spent" = "ready";
	const clear = () => {
		phase = "spent";
		held.clear();
	};
	return {
		clear,
		async review(
			request: ClientRequest,
			signal: AbortSignal,
			remember: boolean,
		) {
			if (phase !== "ready")
				throw new OwnerDeviceFailure("HOBO_OWNER_SESSION_CLOSED");
			phase = "reviewing";
			try {
				const settings = await reviewBitwarden(
					request,
					signal,
					remember,
					manual ? held : undefined,
				);
				const { BWS_SERVER: region, BITWARDEN_SERVER_URL: origin } = settings;
				if (!held.has("BW_CLIENTSECRET"))
					throw new OwnerDeviceFailure("HOBO_OWNER_SESSION_CLOSED");
				phase = "approved";
				return {
					settings,
					clear,
					seed(
						actual: Settings,
						vault: TrustedVault,
						assertCurrent: () => void,
					) {
						if (phase !== "approved")
							throw new OwnerDeviceFailure("HOBO_OWNER_SESSION_CLOSED");
						phase = "spent";
						try {
							assertCurrent();
							checkOwnerSignal(signal);
							if (
								actual.HOBO_SECRET_STORE !== "bitwarden" ||
								actual.BWS_SERVER !== region ||
								actual.BITWARDEN_SERVER_URL !== origin
							)
								throw new OwnerDeviceFailure("HOBO_OWNER_SCOPE_REFUSED");
							supply(vault);
						} finally {
							clear();
						}
					},
				};
			} catch (error) {
				clear();
				throw error;
			}
		},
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
			if (phase !== "ready" || !permitted() || !held.has("BW_CLIENTSECRET"))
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
			if (phase !== "ready" || !permitted())
				throw new OwnerDeviceFailure("HOBO_OWNER_SCOPE_REFUSED");
			phase = "spent";
			supply(vault);
		},
	};
}

export type SuppliedKey = ReturnType<typeof takeOwnerBitwardenKey>;
export type ApprovedKey = Awaited<ReturnType<SuppliedKey["review"]>>;
