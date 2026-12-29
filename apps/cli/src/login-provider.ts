import type { CommandResult } from "@hobo/commands";
import { isJsonString, parseJsonObject } from "./json.js";
import { type OidcIssuerConfig, validOidcIssuer } from "./oidc-device-grant.js";

export function selectLoginProvider(
	config: OidcIssuerConfig | null,
	raw: string | undefined,
	args: readonly string[],
):
	| { config: OidcIssuerConfig | null; provider?: string }
	| { result: CommandResult } {
	const refuse = (code: string, message: string, providers: string[] = []) => ({
		result: {
			ok: false as const,
			status: "error" as const,
			code,
			message,
			remediation: providers.map((provider) => `hobo login ${provider}`),
			data: { command: "login", providers },
		},
	});
	if (config && !validOidcIssuer(config.issuer))
		return refuse(
			"HOBO_LOGIN_PROVIDER_CONFIG_INVALID",
			"Set HOBO_OIDC_ISSUER to an HTTPS issuer URL without credentials, query or fragment.",
		);
	if (raw === undefined && !args.length) return { config };
	const clients = new Map<string, string>();
	const invalid = () =>
		refuse(
			"HOBO_LOGIN_PROVIDER_CONFIG_INVALID",
			"Configure an HTTPS OIDC issuer and distinct public device clients in HOBO_OIDC_PROVIDER_CLIENTS.",
		);
	if (raw !== undefined) {
		if (!config || raw.length > 8192) return invalid();
		for (const [name, client] of Object.entries(parseJsonObject(raw))) {
			if (
				!/^[a-z][a-z0-9-]{0,31}$/.test(name) ||
				name === "logout" ||
				name === "providers" ||
				!isJsonString(client) ||
				!/^[-a-zA-Z0-9._:]{1,256}$/.test(client) ||
				clients.size >= 32
			)
				return invalid();
			clients.set(name, client);
		}
		if (!clients.size || new Set(clients.values()).size !== clients.size)
			return invalid();
	}
	const providers = [...clients.keys()];
	const provider = args[0]?.toLowerCase();
	if (args.length === 1 && provider === "providers")
		return {
			result: {
				ok: true,
				status: "ok",
				code: "HOBO_OK",
				message: providers.length
					? providers.map((name) => `hobo login ${name}`).join("\n")
					: "No named sign-in providers configured.",
				data: { command: "login", providers },
			},
		};
	const clientId = provider && clients.get(provider);
	if (args.length !== 1 || !provider || !clientId || !config)
		return refuse(
			args.length
				? "HOBO_LOGIN_PROVIDER_UNAVAILABLE"
				: "HOBO_LOGIN_PROVIDER_REQUIRED",
			providers.length
				? "Choose a sign-in provider with hobo login <provider>. Available options include " +
						providers.join(", ") +
						"."
				: "No named sign-in providers are configured. Run hobo login for the configured identity service.",
			providers,
		);
	return { provider, config: { ...config, clientId } };
}
