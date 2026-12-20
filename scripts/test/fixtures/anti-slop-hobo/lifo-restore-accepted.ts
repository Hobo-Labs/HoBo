import {
	environmentOverlay,
	propertyOverlay,
} from "../../../../packages/internal/core/kernel/src/scoped-overlay.ts";

export function withEnv(value: string, run: () => void): void {
	const environment = environmentOverlay().open({ HOBO_PROBE: value });
	try {
		run();
	} finally {
		environment.close();
	}
}

export function withFetch(replacement: typeof fetch): () => void {
	const overlay = propertyOverlay(globalThis).open({ fetch: replacement });
	return () => overlay.close();
}

export function chained(replacement: typeof fetch): void {
	const previous = globalThis.fetch;
	globalThis.fetch = (input, init) =>
		input === "local" ? replacement(input, init) : previous(input, init);
}

export function defaultHome(make: () => string): string {
	const home = process.env.HOBO_PROBE_HOME ?? make();
	process.env.HOBO_PROBE_HOME = home;
	return home;
}

export function prependPath(directory: string): void {
	process.env.PATH = `${directory}:${process.env.PATH ?? ""}`;
}

interface FakeProcess {
	env: Record<string, string | undefined>;
}

export function shadowed(process: FakeProcess): void {
	const saved = process.env.HOBO_PROBE;
	process.env.HOBO_PROBE = "x";
	process.env.HOBO_PROBE = saved;
}
