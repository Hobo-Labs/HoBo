const tokens = new Map<string, string>();
export const seen = new Set<string>();

export function cachedToken(key: string, mint: () => string): string {
	const known = tokens.get(key);
	if (known !== undefined) return known;
	const minted = mint();
	tokens.set(key, minted);
	return minted;
}

export function firstSighting(id: string): boolean {
	if (seen.has(id)) return false;
	seen.add(id);
	return true;
}

export function recent(stampMs: number, ttlMs: number): boolean {
	return Date.now() - stampMs < ttlMs;
}

export function stale(stampMs: number, maxAgeMs: number): boolean {
	return maxAgeMs <= Date.now() - stampMs;
}
