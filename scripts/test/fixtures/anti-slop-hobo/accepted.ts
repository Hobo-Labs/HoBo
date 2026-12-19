const LIMIT = 64;
const bounded = new Map<string, string>();
const evicted = new Set<string>();
const registry = new Map<string, string>([["local", "local"]]);
const constant = new Set(["a", "b"]);
const filledAtLoad = new Set<string>();
for (const name of ["x", "y"]) filledAtLoad.add(name);

export function remember(key: string, value: string): string {
	const known = bounded.get(key);
	if (known !== undefined) return known;
	if (bounded.size >= LIMIT) {
		const oldest = bounded.keys().next();
		if (!oldest.done) bounded.delete(oldest.value);
	}
	bounded.set(key, value);
	return value;
}

export function handleOnce(id: string, expired: readonly string[]): boolean {
	for (const old of expired) evicted.delete(old);
	if (evicted.has(id)) return false;
	evicted.add(id);
	return true;
}

export function register(id: string, entry: string): void {
	registry.set(id, entry);
}

export function known(id: string): boolean {
	return constant.has(id) || filledAtLoad.has(id) || registry.has(id);
}

export function isFresh(stampMs: number, ttlMs: number): boolean {
	return Date.now() - stampMs < ttlMs;
}

export function waitUntil(timeoutMs: number): boolean {
	const deadline = Date.now() + timeoutMs;
	return Date.now() < deadline;
}

export function elapsed(startedMs: number): number {
	return Date.now() - startedMs;
}
