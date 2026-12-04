/**
 * Anon OpenSaaS server host chain (zero project API keys).
 *
 * 1) OpenPouch HTTP Instant Lane — one-shot; 429 → cooldown
 * 2) Clawdship Docker (zero-signup competitor) — one-shot; cooldown
 * 3) Cloudflare Temporary Worker + Neon HTTP shim — last resort
 *
 * Never loops/retries free anon hosts (avoids DDoS).
 * Instanode blacklisted (dead 404 API) — never probed here.
 */
import { rm } from "node:fs/promises";

import {
	isRateLimitMessage,
	readHostCooldown,
	writeHostCooldown,
} from "./anon-container-hosts/cooldown.mts";
import { provisionClawdship } from "./anon-container-hosts/clawdship.mts";
import {
	provisionCloudflareTempNeonServer,
	type CloudflareTempNeonServerResult,
} from "./cloudflare-temp-neon-server.mts";
import {
	OpenpouchAnonServerError,
	provisionOpenpouchAnonServer,
	stageOpenSaasAnonServerBundle,
	writeOpenSaasAnonDockerfile,
	type OpenpouchAnonServerResult,
} from "./openpouch-anon-server.mts";

export type AnonServerHostMode =
	| "openpouch-anon"
	| "clawdship-anon"
	| "cloudflare-temp-neon";

export type AnonServerHostResult =
	| (OpenpouchAnonServerResult & { readonly fallbackFrom?: string })
	| {
			readonly ok: true;
			readonly serverUrl: string;
			readonly claimUrl?: string;
			readonly expiresAt?: string;
			readonly authenticated: false;
			readonly ownership: "anonymous";
			readonly mode: "clawdship-anon";
			readonly mocked: boolean;
			readonly fallbackFrom?: string;
	  }
	| (CloudflareTempNeonServerResult & { readonly fallbackFrom?: string });

export type ProvisionAnonOpenSaasServerInput = {
	readonly waspAbsRoot: string;
	readonly databaseUrl: string;
	readonly webClientUrl: string;
	readonly mock?: boolean;
	/** auto (default) | openpouch | clawdship | cloudflare */
	readonly prefer?: "auto" | "openpouch" | "clawdship" | "cloudflare";
};

function parseServerHostPrefer(
	raw: string | undefined,
): "auto" | "openpouch" | "clawdship" | "cloudflare" {
	const trimmed = raw?.trim();
	if (
		trimmed === "auto" ||
		trimmed === "openpouch" ||
		trimmed === "clawdship" ||
		trimmed === "cloudflare"
	) {
		return trimmed;
	}
	return "auto";
}

async function provisionClawdshipAnonServer(input: {
	readonly waspAbsRoot: string;
	readonly databaseUrl: string;
	readonly webClientUrl: string;
	readonly mock?: boolean;
}): Promise<Extract<AnonServerHostResult, { mode: "clawdship-anon" }>> {
	if (input.mock) {
		return {
			ok: true,
			serverUrl: "https://hobo-opensaas-mock.clawdship.dev",
			authenticated: false,
			ownership: "anonymous",
			mode: "clawdship-anon",
			mocked: true,
		};
	}
	const staging = await stageOpenSaasAnonServerBundle(input.waspAbsRoot);
	try {
		await writeOpenSaasAnonDockerfile(staging, 8080);
		const deployed = await provisionClawdship({
			workDir: staging,
			projectHint: `hobo-opensaas-${Date.now().toString(36).slice(-6)}`,
			port: 8080,
			type: "docker",
			env: {
				DATABASE_URL: input.databaseUrl,
				WASP_WEB_CLIENT_URL: input.webClientUrl,
				WASP_SERVER_URL: "https://placeholder.clawdship.dev",
				PORT: "8080",
				NODE_ENV: "development",
			},
		});
		return {
			ok: true,
			serverUrl: deployed.url,
			claimUrl: deployed.claimUrl,
			expiresAt: deployed.expiresAt,
			authenticated: false,
			ownership: "anonymous",
			mode: "clawdship-anon",
			mocked: false,
		};
	} finally {
		await rm(staging, { recursive: true, force: true }).catch(() => {});
	}
}

const defaultHosts = {
	openpouch: provisionOpenpouchAnonServer,
	clawdship: provisionClawdshipAnonServer,
	cloudflare: provisionCloudflareTempNeonServer,
};

/**
 * Prefer OpenPouch → Clawdship competitor → CF Temporary Neon shim.
 */
export async function provisionAnonOpenSaasServer(
	input: ProvisionAnonOpenSaasServerInput,
	hosts = defaultHosts,
): Promise<AnonServerHostResult> {
	const prefer = input.prefer ?? parseServerHostPrefer(process.env.HOBO_OPENSAAS_SERVER_HOST);

	if (input.mock) {
		return hosts.openpouch({
			waspAbsRoot: input.waspAbsRoot,
			databaseUrl: input.databaseUrl,
			webClientUrl: input.webClientUrl,
			mock: true,
		});
	}

	const forceCf = prefer === "cloudflare";
	const forceOpenpouch = prefer === "openpouch";
	const forceClawdship = prefer === "clawdship";
	const openpouchCooldown =
		forceCf || forceClawdship ? null : await readHostCooldown("openpouch-http");
	const clawdshipCooldown =
		forceCf || forceOpenpouch
			? null
			: await readHostCooldown("clawdship");

	if (forceOpenpouch && openpouchCooldown) {
		throw new OpenpouchAnonServerError(
			`OpenPouch is in cooldown until ${new Date(openpouchCooldown.until).toISOString()}`,
		);
	}
	if (forceClawdship && clawdshipCooldown) {
		throw new Error(
			`Clawdship is in cooldown until ${new Date(clawdshipCooldown.until).toISOString()}`,
		);
	}

	const skipOpenpouch = forceCf || forceClawdship || Boolean(openpouchCooldown);

	if (!skipOpenpouch) {
		try {
			return await hosts.openpouch({
				waspAbsRoot: input.waspAbsRoot,
				databaseUrl: input.databaseUrl,
				webClientUrl: input.webClientUrl,
				mock: false,
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (isRateLimitMessage(message)) {
				await writeHostCooldown("openpouch-http", message);
			}
			if (forceOpenpouch) {
				throw error instanceof OpenpouchAnonServerError
					? error
					: new OpenpouchAnonServerError(message);
			}
			// fall through to Clawdship / CF
		}
	}

	const skipClawdship = forceCf || forceOpenpouch || Boolean(clawdshipCooldown);
	if (!skipClawdship) {
		try {
			const server = await hosts.clawdship({
				waspAbsRoot: input.waspAbsRoot,
				databaseUrl: input.databaseUrl,
				webClientUrl: input.webClientUrl,
				mock: false,
			});
			return {
				...server,
				fallbackFrom: skipOpenpouch ? "openpouch-skip" : "openpouch-error",
			};
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (isRateLimitMessage(message)) {
				await writeHostCooldown("clawdship", message);
			}
			if (forceClawdship) {
				throw new Error(`Clawdship anon server failed: ${message}`);
			}
		}
	}

	const cf = await hosts.cloudflare({
		databaseUrl: input.databaseUrl,
	});
	return {
		...cf,
		fallbackFrom: forceCf
			? "prefer-cloudflare"
			: skipOpenpouch
				? "openpouch-cooldown"
				: "competitors-failed",
	};
}
