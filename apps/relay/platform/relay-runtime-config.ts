import { readFileSync } from "node:fs";
import {
	createInfisicalClient,
	type InfisicalClient,
	type JwtSource,
	oidcAuth,
	type ParsedInfisicalBinding,
} from "@hobo/secrets-infisical";
import { getVercelOidcToken } from "@vercel/oidc";
import { RELAY_RUNTIME_CONFIG_KEYS } from "../config/relay-runtime-config-schema.js";
import {
	BUNDLED_STORE_BINDING_FILE,
	type BundledStoreCoordinates,
	parseBundledStoreCoordinates,
	parseRelayRuntimeConfig,
	type RelayRuntimeConfig,
	RelayRuntimeConfigError,
} from "../src/preflight.js";
import {
	type BitwardenBinding,
	parseBitwardenBinding,
} from "./bitwarden-binding.js";
import { bitwardenSource, type WorkloadJwt } from "./bitwarden-runtime.js";

export {
	type BundledStoreCoordinates,
	parseBundledStoreCoordinates,
	parseRelayRuntimeConfig,
	type RelayConfigGaps,
	type RelayRuntimeConfig,
	RelayRuntimeConfigError,
} from "../src/preflight.js";
export type RelayConfigSource = Readonly<{
	kind: "infisical" | "env" | "bitwarden-oidc";
	read(): Promise<Readonly<Record<string, string>>>;
	binding?: ParsedInfisicalBinding;
}>;

export function envRelayConfigSource(
	env: Readonly<Record<string, string | undefined>>,
): RelayConfigSource {
	return Object.freeze({
		kind: "env",
		async read() {
			const entries: Record<string, string> = {};
			for (const key of RELAY_RUNTIME_CONFIG_KEYS) {
				const value = env[key];
				if (value !== undefined) entries[key] = value;
			}
			return entries;
		},
	});
}

export function infisicalRelayConfigSource(
	client: InfisicalClient,
): RelayConfigSource {
	return Object.freeze({
		kind: "infisical",
		binding: client.binding,
		async read() {
			const entries: Record<string, string> = {};
			for (const secret of await client.listSecrets())
				entries[secret.secretKey] = secret.value;
			return entries;
		},
	});
}

export const vercelOidcJwtSource: JwtSource = () => getVercelOidcToken();

export const BUNDLED_STORE_BINDING_URL = new URL(
	import.meta.url.endsWith(".ts")
		? `../${BUNDLED_STORE_BINDING_FILE}`
		: `../../${BUNDLED_STORE_BINDING_FILE}`,
	import.meta.url,
);

function readBundledStoreCoordinates():
	| BundledStoreCoordinates
	| BitwardenBinding
	| undefined {
	let text: string;
	try {
		text = readFileSync(BUNDLED_STORE_BINDING_URL, "utf8");
	} catch {
		return undefined;
	}
	try {
		return parseBitwardenBinding(text) ?? parseBundledStoreCoordinates(text);
	} catch {
		throw new RelayRuntimeConfigError("invalid bundled store binding", [
			BUNDLED_STORE_BINDING_FILE,
		]);
	}
}

function bundledRelayConfigSource(
	bundled: BundledStoreCoordinates,
	options: Readonly<{ jwt?: JwtSource; fetch?: typeof fetch }>,
): RelayConfigSource {
	const auth = oidcAuth({
		identityId: bundled.identityId,
		jwt: options.jwt ?? vercelOidcJwtSource,
	});
	return infisicalRelayConfigSource(
		options.fetch === undefined
			? createInfisicalClient({ binding: bundled.binding, auth })
			: createInfisicalClient({
					binding: bundled.binding,
					auth,
					fetch: options.fetch,
				}),
	);
}

export function relayConfigSourceFromEnv(
	env: Readonly<Record<string, string | undefined>>,
	options: Readonly<{
		jwt?: JwtSource;
		fetch?: typeof fetch;
		workloadJwt?: WorkloadJwt;
		bundled?: () => BundledStoreCoordinates | BitwardenBinding | undefined;
	}> = {},
): RelayConfigSource {
	const declared = env.HOBO_CI_CONFIG_SERVICE;
	const hosted =
		env.VERCEL_ENV === "production" || env.VERCEL_ENV === "preview";
	const bundled =
		hosted || declared === "infisical" || declared === "bitwarden-oidc"
			? (options.bundled ?? readBundledStoreCoordinates)()
			: undefined;
	if (bundled && "kind" in bundled) {
		if (
			(declared !== undefined && declared !== "bitwarden-oidc") ||
			env.VERCEL_ENV !== bundled.environment ||
			(env.VERCEL_PROJECT_ID !== undefined &&
				env.VERCEL_PROJECT_ID !== bundled.vercelProjectId)
		)
			throw new RelayRuntimeConfigError(
				"Workload binding does not match this deployment",
			);
		return bitwardenSource(bundled, options);
	}
	if (declared === "env" && env.VERCEL_ENV !== "production")
		return envRelayConfigSource(env);
	if (declared !== undefined && declared !== "infisical")
		throw new RelayRuntimeConfigError(
			"unsupported config service for this environment",
			["HOBO_CI_CONFIG_SERVICE"],
		);
	if (declared === undefined && env.VERCEL_ENV !== "production")
		return envRelayConfigSource(env);
	if (bundled !== undefined) return bundledRelayConfigSource(bundled, options);
	throw new RelayRuntimeConfigError(
		"no store binding is bundled with this deployment; HoBo bundles it into a prebuilt build from the owner's store session",
		[BUNDLED_STORE_BINDING_FILE],
	);
}

export type RelayRuntimeConfigLoader = Readonly<{
	load(): Promise<RelayRuntimeConfig>;
	invalidate(): void;
}>;

export function createRelayRuntimeConfigLoader(
	options: Readonly<{
		source: RelayConfigSource;
		ttlMs?: number;
		now?: () => number;
		onRefreshFailed?: (error: Error) => void;
	}>,
): RelayRuntimeConfigLoader {
	const scoped = options.source.kind === "bitwarden-oidc";
	const ttlMs = options.ttlMs ?? 60_000;
	const now = options.now ?? Date.now;
	let cached: { config: RelayRuntimeConfig; readAt: number } | undefined;
	let pending: Promise<RelayRuntimeConfig> | undefined;
	let generation = 0;

	async function refresh(start: number): Promise<RelayRuntimeConfig> {
		const readAt = now();
		try {
			const config = parseRelayRuntimeConfig(await options.source.read());
			if (start !== generation) return load();
			if (!scoped) cached = { config, readAt };
			return config;
		} catch (error) {
			if (start !== generation) return load();
			if (!cached) throw error;
			options.onRefreshFailed?.(
				error instanceof Error
					? error
					: new RelayRuntimeConfigError("config refresh failed"),
			);
			cached = { config: cached.config, readAt };
			return cached.config;
		}
	}

	async function load(): Promise<RelayRuntimeConfig> {
		if (cached && now() - cached.readAt < ttlMs) return cached.config;
		const start = generation;
		pending ??= refresh(start).finally(() => {
			if (start === generation) pending = undefined;
		});
		return pending;
	}

	return Object.freeze({
		load,
		invalidate() {
			generation += 1;
			pending = undefined;
			cached = undefined;
		},
	});
}
