const KNOWN = ["a", "b"] as const;

export function copy(
	source: ReadonlyMap<string, number>,
): ReadonlyMap<string, number> {
	return new Map(source);
}

export function indexKnown(): ReadonlyMap<string, number> {
	return new Map(KNOWN.map((name, index) => [name, index]));
}

export function label(name: string | undefined): string {
	return name ?? "unnamed";
}

export function home(): string | undefined {
	return process.env.HOBO_HOME ?? undefined;
}

export function count(values: readonly number[]): number {
	return values.length || 1;
}
