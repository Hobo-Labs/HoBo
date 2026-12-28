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

export const DEFAULT_MONTHLY_CACHE_COMMANDS = 500_000;
