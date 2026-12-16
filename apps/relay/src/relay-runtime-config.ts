/**
 * The hosted relay's runtime configuration, loaded from the config service
 * (ADR-0179, phase 3). Not wired into `entry.ts` yet: a later phase does that.
 *
 * - `infisical`: the relay signs in to Infisical with its Vercel OIDC token
 *   (OIDC Auth, no secret zero) and lists one folder: the config document
 *   (`HOBO_CI_CONFIG_JSON`) and every secret arrive in one request.
 * - `env`: the same keys from the process environment, for local runs and
 *   tests. Both give the same `RelayRuntimeConfig`.
 *
 * Parse, don't validate: the entries cross `parseRelayRuntimeConfig` once and
 * become the derived `RelayRuntimeConfig`; the loader keeps it in memory for a
 * TTL, and a failed refresh keeps the last good copy.
 */

import { readFileSync } from "node:fs";
import {
	createInfisicalClient,
	type InfisicalClient,
	type JwtSource,
	oidcAuth,
	type ParsedInfisicalBinding,
	parseInfisicalBinding,
} from "@hobo/secrets-infisical";
import { getVercelOidcToken } from "@vercel/oidc";
import { z } from "zod";
import {
	RELAY_DERIVED_KEYS,
	withDerivedRelayKeys,
} from "./relay-derived-keys.js";
import {
	RELAY_RUNTIME_CONFIG_KEYS,
	RelayRuntimeConfigSchema,
} from "./relay-runtime-config-schema.js";

declare const relayConfigBrand: unique symbol;

// domain-view: the parsed, branded form of RelayRuntimeConfig in
// data-models/relay_runtime_config.proto, keyed by its JSON names (the
// environment variable names the relay's composition reads).
export type RelayRuntimeConfig = Readonly<
	z.infer<typeof RelayRuntimeConfigSchema>
> & { readonly [relayConfigBrand]: "RelayRuntimeConfig" };

export type RelayConfigGaps = Readonly<{
	missing: readonly string[];
	invalid: readonly string[];
}>;

/** Raised when entries do not form a valid configuration. Names keys, never values. */
export class RelayRuntimeConfigError extends Error {
	readonly keys: readonly string[];
	readonly gaps: RelayConfigGaps | undefined;
	constructor(
		message: string,
		keys: readonly string[] = [],
		gaps?: RelayConfigGaps,
	) {
		super(keys.length ? `${message}: ${keys.join(", ")}` : message);
		this.name = "RelayRuntimeConfigError";
		this.keys = Object.freeze([...keys]);
		this.gaps =
			gaps === undefined
				? undefined
				: Object.freeze({
						missing: Object.freeze([...gaps.missing]),
						invalid: Object.freeze([...gaps.invalid]),
					});
	}
}

const KNOWN = new Set(RELAY_RUNTIME_CONFIG_KEYS);
const RETIRED_FLEET_VERDICT_KEYS: ReadonlySet<string> = new Set([
	"HOBO_CI_FLEET_REPORTERS_JSON",
	"HOBO_CI_FLEET_VERDICT_SERVING",
	"HOBO_CI_FLEET_VERDICT_DAILY_BLOCK_MINUTES",
]);
const DERIVED: ReadonlySet<string> = new Set(RELAY_DERIVED_KEYS);

function configGaps(
	keys: readonly string[],
	present: Readonly<Record<string, string>>,
): RelayConfigGaps {
	const named = keys.filter((key) => KNOWN.has(key));
	return {
		missing: named.filter(
			(key) => !Object.hasOwn(present, key) && !DERIVED.has(key),
		),
		invalid: named.filter((key) => Object.hasOwn(present, key)),
	};
}

export function parseRelayRuntimeConfig(
	entries: Readonly<Record<string, string>>,
): RelayRuntimeConfig {
	// An empty entry reads as unset, as an empty environment variable does.
	const present = Object.fromEntries(
		Object.entries(entries).filter(
			([key, value]) => value !== "" && !RETIRED_FLEET_VERDICT_KEYS.has(key),
		),
	);
	const unknown = Object.keys(present).filter((key) => !KNOWN.has(key));
	if (unknown.length)
		throw new RelayRuntimeConfigError(
			"the config service holds entries the relay does not use",
			unknown.sort(),
		);
	// The session key, the Sandbox proxy token key and CRON_SECRET are derived
	// from the App private key unless the store holds them
	// (relay-derived-keys.ts).
	const parsed = RelayRuntimeConfigSchema.safeParse(
		withDerivedRelayKeys(present),
	);
	if (!parsed.success) {
		// Zod's issues can quote input; report the keys only.
		const keys = [
			...new Set(
				parsed.error.issues.map((issue) =>
					issue.path.length ? String(issue.path[0]) : "(document)",
				),
			),
		].sort();
		throw new RelayRuntimeConfigError(
			"invalid relay configuration",
			keys,
			configGaps(keys, present),
		);
	}
	// SAFETY: the schema above accepted exactly these entries.
	return Object.freeze(parsed.data) as RelayRuntimeConfig;
}

/** Where the relay's entries come from. `read` returns every entry, values included. */
export type RelayConfigSource = Readonly<{
	kind: "infisical" | "env";
	read(): Promise<Readonly<Record<string, string>>>;
	binding?: ParsedInfisicalBinding;
}>;

/** The relay's keys from an environment; everything else in it is ignored. */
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

/** Every entry of the bound Infisical folder, in one request. */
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

/**
 * The relay's Vercel OIDC token. Vercel delivers it per request (the
 * `x-vercel-oidc-token` header) and says not to cache it, so this must run
 * inside a request: https://vercel.com/docs/oidc/reference
 */
export const vercelOidcJwtSource: JwtSource = () => getVercelOidcToken();

const BUNDLED_STORE_BINDING_FILE = "deploy/secret-store.binding.json";

// public-contract: the store coordinates HoBo bundles into the production build from the owner's store session; never committed.
export const BUNDLED_STORE_BINDING_URL = new URL(
	`../${BUNDLED_STORE_BINDING_FILE}`,
	import.meta.url,
);

const BundledBindingSchema = z
	.object({
		kind: z.string(),
		endpoint: z.string(),
		projectId: z.string(),
		environment: z.string(),
		secretPath: z.string(),
		relayIdentityId: z.string(),
	})
	.passthrough();

export type BundledStoreCoordinates = Readonly<{
	binding: ParsedInfisicalBinding;
	identityId: string;
}>;

export function parseBundledStoreCoordinates(
	text: string,
): BundledStoreCoordinates | undefined {
	let json: unknown;
	try {
		json = JSON.parse(text);
	} catch {
		throw new RelayRuntimeConfigError("invalid bundled store binding");
	}
	const record = BundledBindingSchema.safeParse(json);
	if (!record.success)
		throw new RelayRuntimeConfigError("invalid bundled store binding", [
			BUNDLED_STORE_BINDING_FILE,
		]);
	if (
		record.data.kind !== "infisical-cloud-attach" &&
		record.data.kind !== "infisical-self-hosted"
	)
		return undefined;
	try {
		const binding = parseInfisicalBinding({
			siteUrl: record.data.endpoint,
			projectId: record.data.projectId,
			environment: record.data.environment,
			secretPath: record.data.secretPath,
		});
		const identityId = record.data.relayIdentityId;
		// Validated by the same parser OIDC Auth uses; throws on a bad id.
		oidcAuth({ identityId, jwt: vercelOidcJwtSource });
		return Object.freeze({ binding, identityId });
	} catch {
		throw new RelayRuntimeConfigError("invalid bundled store binding", [
			BUNDLED_STORE_BINDING_FILE,
		]);
	}
}

function readBundledStoreCoordinates(): BundledStoreCoordinates | undefined {
	let text: string;
	try {
		text = readFileSync(BUNDLED_STORE_BINDING_URL, "utf8");
	} catch {
		return undefined;
	}
	return parseBundledStoreCoordinates(text);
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
		bundled?: () => BundledStoreCoordinates | undefined;
	}> = {},
): RelayConfigSource {
	const declared = env.HOBO_CI_CONFIG_SERVICE;
	if (declared === "env" && env.VERCEL_ENV !== "production")
		return envRelayConfigSource(env);
	if (declared !== undefined && declared !== "infisical")
		throw new RelayRuntimeConfigError(
			"unsupported config service for this environment",
			["HOBO_CI_CONFIG_SERVICE"],
		);
	if (declared === undefined && env.VERCEL_ENV !== "production")
		return envRelayConfigSource(env);
	const bundled = (options.bundled ?? readBundledStoreCoordinates)();
	if (bundled !== undefined) return bundledRelayConfigSource(bundled, options);
	throw new RelayRuntimeConfigError(
		"no store binding is bundled with this deployment; HoBo bundles it into a prebuilt build from the owner's store session",
		[BUNDLED_STORE_BINDING_FILE],
	);
}

export type RelayRuntimeConfigLoader = Readonly<{
	/** The configuration, read at most once per TTL. */
	load(): Promise<RelayRuntimeConfig>;
	/** Forget the cached copy; the next load reads the source. */
	invalidate(): void;
}>;

/**
 * Reads once, then at most once per `ttlMs` (default a minute). Concurrent
 * loads share one read. A refresh that fails keeps the last good copy and
 * calls `onRefreshFailed` (with the error, which names keys or an Infisical
 * code, never a value); with no good copy yet, the load fails.
 */
export function createRelayRuntimeConfigLoader(
	options: Readonly<{
		source: RelayConfigSource;
		ttlMs?: number;
		now?: () => number;
		onRefreshFailed?: (error: Error) => void;
	}>,
): RelayRuntimeConfigLoader {
	const ttlMs = options.ttlMs ?? 60_000;
	const now = options.now ?? Date.now;
	let cached: { config: RelayRuntimeConfig; readAt: number } | undefined;
	let pending: Promise<RelayRuntimeConfig> | undefined;

	async function refresh(): Promise<RelayRuntimeConfig> {
		const readAt = now();
		try {
			const config = parseRelayRuntimeConfig(await options.source.read());
			cached = { config, readAt };
			return config;
		} catch (error) {
			if (!cached) throw error;
			options.onRefreshFailed?.(
				error instanceof Error
					? error
					: new RelayRuntimeConfigError("config refresh failed"),
			);
			// Retry after another TTL, not on every request.
			cached = { config: cached.config, readAt };
			return cached.config;
		}
	}

	return Object.freeze({
		async load() {
			if (cached && now() - cached.readAt < ttlMs) return cached.config;
			pending ??= refresh().finally(() => {
				pending = undefined;
			});
			return pending;
		},
		invalidate() {
			cached = undefined;
		},
	});
}
