export function portFromFlags(flags: { readonly port?: string }): number {
	return Number(flags.port) || 3000;
}

export function tenantFromEnvironment(): string {
	return process.env.HOBO_TENANT?.trim() || "local";
}

export function workersFromEnvironment(): number {
	return Number.parseInt(process.env.HOBO_WORKERS ?? "", 10) || 4;
}

export function timeoutFromEnvironment(
	env: Readonly<Record<string, string | undefined>>,
): number {
	const parsed = parseTimeout(env.HOBO_TIMEOUT_MS);
	return parsed ?? 1000;
}

function parseTimeout(text: string | undefined): number | undefined {
	return text === undefined ? undefined : Number(text);
}

export function weight(value: string): number {
	return Number(value) || 0;
}

export function byName(
	items: readonly { readonly name: string }[],
): ReadonlyMap<string, { readonly name: string }> {
	return new Map(items.map((item) => [item.name, item]));
}

export function fromEntries(
	entries: readonly (readonly [string, number])[],
): ReadonlyMap<string, number> {
	return new Map(entries);
}
