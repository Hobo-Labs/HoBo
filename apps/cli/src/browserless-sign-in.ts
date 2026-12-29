import { realpath } from "node:fs/promises";
import {
	HOBO_SIGN_IN,
	hoboToolsDir,
	machineRunner,
	type OwnerChannel,
	ownerLocator,
	ownerStoreSessionEnvironment,
	provisionInfisicalAccess,
	storeIdOf,
	whichOnPath,
} from "@hobo/ci-cli";
import { defaultHoboHome } from "./bare-metal-yard.js";
import { loadHoboProfile } from "./hobo-profile.js";
import { isJsonObject, isJsonString, parseJsonValue } from "./json.js";
import {
	resolveOidcIssuerConfig,
	verifyProfileToken,
} from "./oidc-device-grant.js";
import { ownerStoreEnvironment } from "./owner-store-env.js";

type Env = NodeJS.ProcessEnv;

type Refusal = Readonly<{ ok: false; message: string; remediation: string }>;

const refuse = (message: string, remediation: string): Refusal => ({
	ok: false,
	message,
	remediation,
});

export async function hoboSession(
	env: Env,
	{
		home = defaultHoboHome(env),
		fetch: request = fetch,
	}: { home?: string; fetch?: typeof fetch } = {},
) {
	const config = resolveOidcIssuerConfig(env);
	if (!config)
		return refuse(
			"No OpenID Connect issuer is configured for the HoBo sign-in.",
			"Set HOBO_OIDC_ISSUER to an issuer with device sign-in that Infisical can reach over HTTPS, then run `hobo login`.",
		);
	if (URL.parse(config.issuer)?.protocol !== "https:")
		return refuse(
			"The configured OpenID Connect issuer does not use HTTPS, so its sign-in cannot open Infisical.",
			"Set HOBO_OIDC_ISSUER to an https address, then run `hobo login`.",
		);
	const session = loadHoboProfile(home)?.session;
	const expired = refuse(
		"Your HoBo sign-in on this machine is missing or has expired.",
		"Run `hobo login` on this machine and approve its code from any device.",
	);
	if (!session) return expired;
	let unreachable = false;
	const watched: typeof fetch = async (input, init) => {
		const response = await request(input, init).catch((error) => {
			unreachable = true;
			throw error;
		});
		if (response.status >= 500) unreachable = true;
		return response;
	};
	const verified = await verifyProfileToken(config, session, watched).catch(
		() => false,
	);
	if (verified) return { ok: true, config, token: session.token } as const;
	return unreachable
		? refuse(
				"The issuer of your HoBo sign-in did not answer, so HoBo could not check it.",
				`Check that this machine can reach ${config.issuer}.`,
			)
		: expired;
}

export const hoboSessionSource =
	(env: Env, options: Parameters<typeof hoboSession>[1] = {}) =>
	async (): Promise<string> => {
		const session = await hoboSession(env, options);
		if (!session.ok) throw new Error(session.message);
		return session.token;
	};

function subjectOf(token: string): string {
	const claims = parseJsonValue(
		Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"),
	);
	return isJsonObject(claims) && isJsonString(claims.sub) ? claims.sub : "";
}

export type ServerAccess =
	| Readonly<{ ok: true; settings: Readonly<Record<string, string>> }>
	| Refusal;

export type PrepareServerAccess = (
	input: Readonly<{
		server: string;
		projectDir: string;
		env: Env;
		home?: string | undefined;
		owner?: OwnerChannel | undefined;
	}>,
) => Promise<ServerAccess>;

const LOOPBACK_HOST = /^(?:localhost|.*\.localhost|127\..*|\[::1\])$/u;

const serverCredentials = (store: string) =>
	store === "1password"
		? "1Password's CLI needs your account password and Secret Key, or a service account token,"
		: "Bitwarden's CLI needs your personal API key";

export function serverAccessPreparer(
	deps: Partial<
		Pick<
			Parameters<typeof provisionInfisicalAccess>[0],
			"run" | "which" | "fetch" | "interactive"
		>
	> = {},
): PrepareServerAccess {
	return async ({ server, projectDir, env, home, owner }) => {
		const locator = ownerLocator({
			cwd: await realpath(projectDir),
			env,
			...(owner && { ownerChannel: owner }),
		});
		const plainEnv = await ownerStoreSessionEnvironment(
			{ locator },
			ownerStoreEnvironment(env),
		);
		const saved = await locator.read();
		const store = storeIdOf(
			plainEnv.HOBO_SECRET_STORE || saved.HOBO_SECRET_STORE,
		);
		if (store !== "infisical")
			return refuse(
				`Nothing could be installed on the server, because it has no browser. ${serverCredentials(store)} on the server itself, and HoBo never puts those there.`,
				"Choose Infisical as this project's CD owner store with HoBo MCP's choose_secret_store, save the provider access token there, then run `hobo up` again.",
			);
		const session = await hoboSession(env, {
			...(home !== undefined && { home }),
			...(deps.fetch && { fetch: deps.fetch }),
		});
		if (!session.ok)
			return refuse(
				`The new server has no browser, so HoBo prepares its sign-in from this computer. ${session.message}`,
				`${session.remediation} Then run \`hobo up\` again.`,
			);
		const { config, token } = session;
		const siteUrl = URL.parse(
			plainEnv.INFISICAL_SITE_URL ||
				saved.INFISICAL_SITE_URL ||
				"https://app.infisical.com",
		)?.origin;
		if (
			!siteUrl?.startsWith("https://") ||
			LOOPBACK_HOST.test(new URL(siteUrl).hostname)
		)
			return refuse(
				"The new server could not reach this Infisical address. It needs a public https address.",
				"Correct INFISICAL_SITE_URL, then run `hobo up` again.",
			);
		const access = await provisionInfisicalAccess({
			family: "cd",
			server,
			workloadOidc: {
				discoveryUrl: config.issuer,
				issuer: config.issuer,
				audience: config.audience,
				subject: subjectOf(token),
			},
			folder: { environment: "prod", path: "/hobo-cd" },
			run: deps.run ?? machineRunner(),
			which: deps.which ?? whichOnPath,
			toolsDir: hoboToolsDir(),
			fetch: deps.fetch ?? fetch,
			emit: () => undefined,
			interactive:
				deps.interactive ??
				Boolean(process.stdin.isTTY && process.stderr.isTTY),
			apiOrigin: siteUrl,
			...(owner && { owner }),
		});
		if (access.kind === "refused")
			return refuse(access.message, access.remediation.join(" "));
		return {
			ok: true,
			settings: {
				HOBO_SECRET_STORE: "infisical",
				INFISICAL_SIGN_IN: HOBO_SIGN_IN,
				INFISICAL_SITE_URL: siteUrl,
				INFISICAL_PROJECT_ID: access.projectId,
				INFISICAL_ENVIRONMENT: access.environment,
				INFISICAL_IDENTITY_ID: access.identityId,
				HOBO_OIDC_ISSUER: config.issuer,
				HOBO_OIDC_CLIENT_ID: config.clientId,
				HOBO_OIDC_AUDIENCE: config.audience,
				...(env.HOBO_OIDC_PROVIDER_CLIENTS
					? { HOBO_OIDC_PROVIDER_CLIENTS: env.HOBO_OIDC_PROVIDER_CLIENTS }
					: undefined),
			},
		};
	};
}

export const shellSettings = (settings: Readonly<Record<string, string>>) =>
	Object.entries(settings)
		.map(
			([name, value]) => `export ${name}='${value.replaceAll("'", `'\\''`)}'`,
		)
		.join("\n");
