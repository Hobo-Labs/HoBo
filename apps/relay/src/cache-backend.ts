import {
	createMemoryRedisExecutor,
	createRedisEphemeralState,
	type KvRedisExecutor,
	type MeteredExecutor,
	meterExecutor,
} from "@hobo/data-kv";
import {
	createUpstashEphemeralState,
	resolveUpstashRestEnv,
	UPSTASH_REST_ENV_PAIRS,
} from "@hobo/data-upstash";
import type { EphemeralStatePort } from "@hobo-labs/core";
import type { FleetUsageUnit } from "@hobo-labs/engine/matching/routing";

type Env = Readonly<Record<string, string | undefined>>;

const REDIS_URL_NAMES = ["VALKEY_URL", "REDIS_URL"] as const;
const TURSO_NAMES = ["TURSO_DATABASE_URL", "TURSO_AUTH_TOKEN"] as const;
const BLOB_STORE_NAME = "BLOB_STORE_ID";

export const CACHE_BACKEND_KINDS = [
	"upstash-rest",
	"redis-protocol",
	"libsql",
	"vercel-blob",
	"memory",
] as const;
export type CacheBackendKind = (typeof CACHE_BACKEND_KINDS)[number];

export const CACHE_BACKEND_IDS = [
	"upstash",
	"valkey",
	"redis",
	"turso",
	"blob",
	"memory",
] as const;
export type CacheBackendId = (typeof CACHE_BACKEND_IDS)[number];

export type CacheBackendBinding = Readonly<{
	id: CacheBackendId;
	kind: CacheBackendKind;
	names: readonly string[];
}>;

export type CacheBindings = Readonly<{
	members: readonly CacheBackendBinding[];
	candidates: readonly string[];
}>;

export class CacheBindingError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CacheBindingError";
	}
}

export function onVercel(env: Env): boolean {
	return env.VERCEL_ENV === "production" || env.VERCEL_ENV === "preview";
}

const present = (value: string | undefined) =>
	value !== undefined && value.trim() !== "";

export function discoverCacheBackends(env: Env): CacheBindings {
	const candidates: string[] = [];
	const members: CacheBackendBinding[] = [];
	for (const pair of UPSTASH_REST_ENV_PAIRS)
		if (env[pair.url] || env[pair.token]) candidates.push(pair.url);
	for (const name of REDIS_URL_NAMES) if (env[name]) candidates.push(name);
	for (const name of TURSO_NAMES) if (env[name]) candidates.push(name);
	if (env[BLOB_STORE_NAME]) candidates.push(BLOB_STORE_NAME);

	const rest = resolveUpstashRestEnv(env);
	if (rest)
		members.push({
			id: "upstash",
			kind: "upstash-rest",
			names: [rest.source.url, rest.source.token],
		});
	for (const name of REDIS_URL_NAMES) {
		const url = env[name];
		if (!present(url)) continue;
		if (!/^rediss?:\/\//u.test(url ?? ""))
			throw new CacheBindingError(
				`${name} must be a redis:// or rediss:// URL`,
			);
		if (name === "REDIS_URL" && url === env.VALKEY_URL) continue;
		members.push({
			id: name === "VALKEY_URL" ? "valkey" : "redis",
			kind: "redis-protocol",
			names: [name],
		});
	}
	const [tursoUrl, tursoToken] = TURSO_NAMES;
	if (present(env[tursoUrl]) || present(env[tursoToken])) {
		if (!present(env[tursoUrl]) || !present(env[tursoToken]))
			throw new CacheBindingError(
				`${present(env[tursoUrl]) ? tursoToken : tursoUrl} is not set although ${present(env[tursoUrl]) ? tursoUrl : tursoToken} is`,
			);
		members.push({ id: "turso", kind: "libsql", names: [...TURSO_NAMES] });
	}
	if (present(env[BLOB_STORE_NAME]))
		members.push({
			id: "blob",
			kind: "vercel-blob",
			names: [BLOB_STORE_NAME],
		});
	if (members.length > 0) return { members, candidates };
	if (onVercel(env))
		throw new CacheBindingError(
			"no cache is bound: set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN (or KV_REST_API_URL and KV_REST_API_TOKEN), VALKEY_URL or REDIS_URL, TURSO_DATABASE_URL and TURSO_AUTH_TOKEN, or BLOB_STORE_ID",
		);
	return {
		members: [{ id: "memory", kind: "memory", names: [] }],
		candidates,
	};
}

export const CACHE_BILLED_UNITS: Readonly<
	Record<CacheBackendKind, readonly FleetUsageUnit[]>
> = Object.freeze({
	"upstash-rest": ["commands"],
	"redis-protocol": ["commands"],
	memory: ["commands"],
	libsql: ["rows-read", "rows-written"],
	"vercel-blob": ["simple-operations", "advanced-operations"],
});

export type CacheUsage = Readonly<Partial<Record<FleetUsageUnit, number>>>;

export type OpenedCacheBackend = Readonly<{
	binding: CacheBackendBinding;
	state: EphemeralStatePort;
	units: readonly FleetUsageUnit[];
	usage(): CacheUsage;
	close(): Promise<void>;
}>;

export type OpenCacheOptions = Readonly<{
	fetch?: typeof fetch;
	blobSdk?: import("@hobo/data-vercel-blob").VercelBlobSdk;
}>;

function commandsBackend(
	binding: CacheBackendBinding,
	open: (wrap: (executor: KvRedisExecutor) => MeteredExecutor) => Readonly<{
		state: EphemeralStatePort;
		close(): Promise<void>;
	}>,
): OpenedCacheBackend {
	let meter: MeteredExecutor | undefined;
	const opened = open((executor) => {
		meter = meterExecutor(executor);
		return meter;
	});
	const metered = meter;
	if (!metered) throw new Error("cache executor was not metered");
	return Object.freeze({
		binding,
		state: opened.state,
		units: CACHE_BILLED_UNITS[binding.kind],
		usage: () => ({ commands: metered.usage().total }),
		close: () => opened.close(),
	});
}

export async function openCacheBackend(
	binding: CacheBackendBinding,
	env: Env,
	options: OpenCacheOptions = {},
): Promise<OpenedCacheBackend> {
	switch (binding.kind) {
		case "upstash-rest": {
			const rest = resolveUpstashRestEnv(env);
			if (!rest) throw new CacheBindingError(`${binding.names[0]} is not set`);
			return commandsBackend(binding, (wrap) => ({
				state: createUpstashEphemeralState({
					restEndpointUrl: rest.restEndpointUrl,
					resolveToken: rest.resolveToken,
					network: { fetchImpl: options.fetch ?? fetch },
					wrap,
				}),
				close: async () => {},
			}));
		}
		case "redis-protocol": {
			const name = binding.names[0] ?? "VALKEY_URL";
			const url = env[name];
			if (!url) throw new CacheBindingError(`${name} is not set`);
			const { createRespEphemeralState } = await import("@hobo/data-kv/resp");
			return commandsBackend(binding, (wrap) => {
				const resp = createRespEphemeralState({ url, wrap });
				return { state: resp.state, close: () => resp.close() };
			});
		}
		case "libsql": {
			const turso = await import("@hobo/data-turso");
			const meter = turso.createLibsqlUsageMeter();
			const tursoOptions: Parameters<
				typeof turso.createTursoEphemeralState
			>[0] = {
				env,
				wrap: (client) =>
					turso.meterLibsqlClient(client, { onRequest: meter.onRequest }),
				onRows: meter.onRows,
			};
			const withFetch = options.fetch
				? { ...tursoOptions, fetch: options.fetch }
				: tursoOptions;
			let opened: ReturnType<typeof turso.createTursoEphemeralState>;
			try {
				opened = turso.createTursoEphemeralState(withFetch);
			} catch (error) {
				throw new CacheBindingError(
					error instanceof Error ? error.message : "Turso binding refused",
				);
			}
			if (!opened) throw new CacheBindingError("TURSO_DATABASE_URL is not set");
			const client = opened;
			return Object.freeze({
				binding,
				state: client.port,
				units: CACHE_BILLED_UNITS.libsql,
				usage: () => {
					const usage = meter.usage();
					return {
						"rows-read": usage.rowsRead,
						"rows-written": usage.rowsWritten,
					};
				},
				close: async () => client.close(),
			});
		}
		case "vercel-blob": {
			const blob = await import("@hobo/data-vercel-blob");
			const sdk = blob.meterVercelBlobSdk(
				options.blobSdk ?? blob.vercelBlobSdk,
			);
			let opened: ReturnType<typeof blob.createVercelBlobEphemeralStateFromEnv>;
			try {
				opened = blob.createVercelBlobEphemeralStateFromEnv({ env, sdk });
			} catch (error) {
				throw new CacheBindingError(
					error instanceof Error ? error.message : "Blob binding refused",
				);
			}
			if (!opened) throw new CacheBindingError(`${BLOB_STORE_NAME} is not set`);
			const port = opened.port;
			return Object.freeze({
				binding,
				state: port,
				units: CACHE_BILLED_UNITS["vercel-blob"],
				usage: () => {
					const usage = sdk.usage();
					return {
						"simple-operations": usage.simple,
						"advanced-operations": usage.advanced,
					};
				},
				close: async () => {},
			});
		}
		case "memory":
			return commandsBackend(binding, (wrap) => ({
				state: createRedisEphemeralState({
					executor: wrap(createMemoryRedisExecutor()),
				}),
				close: async () => {},
			}));
	}
}

export async function openCacheBackends(
	bindings: CacheBindings,
	env: Env,
	options: OpenCacheOptions = {},
): Promise<readonly OpenedCacheBackend[]> {
	const opened: OpenedCacheBackend[] = [];
	try {
		for (const binding of bindings.members)
			opened.push(await openCacheBackend(binding, env, options));
	} catch (error) {
		await Promise.all(
			opened.map((backend) => backend.close().catch(() => undefined)),
		);
		throw error;
	}
	return opened;
}

export const CACHE_CONFIG_KEYS = [
	"VALKEY_URL",
	"TURSO_DATABASE_URL",
	"TURSO_AUTH_TOKEN",
	"BLOB_STORE_ID",
] as const;

export type CacheBindingEnv = Readonly<{
	env: Env;
	fromConfig: readonly string[];
}>;

export function cacheBindingEnv(
	env: Env,
	config: Readonly<
		Partial<Record<(typeof CACHE_CONFIG_KEYS)[number], string | undefined>>
	>,
): CacheBindingEnv {
	const merged = { ...env };
	const fromConfig: string[] = [];
	for (const name of CACHE_CONFIG_KEYS) {
		const value = config[name];
		if (present(merged[name]) || !present(value)) continue;
		merged[name] = value;
		fromConfig.push(name);
	}
	return { env: merged, fromConfig };
}

export const DEFAULT_MONTHLY_CACHE_COMMANDS = 500_000;

export function monthlyCommandAllowance(env: Env): number {
	const raw = env.HOBO_CI_CACHE_MONTHLY_COMMANDS;
	if (raw === undefined || raw === "") return DEFAULT_MONTHLY_CACHE_COMMANDS;
	if (!/^[1-9]\d{0,11}$/u.test(raw))
		throw new CacheBindingError(
			"HOBO_CI_CACHE_MONTHLY_COMMANDS must be a positive whole number",
		);
	return Number(raw);
}
