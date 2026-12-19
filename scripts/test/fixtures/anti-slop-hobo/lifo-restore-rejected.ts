export function withEnv(value: string, run: () => void): void {
	const saved = process.env.HOBO_PROBE;
	process.env.HOBO_PROBE = value;
	run();
	process.env.HOBO_PROBE = saved;
}

export function withEnvs(values: Record<string, string>): () => void {
	const saved = new Map<string, string | undefined>();
	for (const [key, value] of Object.entries(values)) {
		saved.set(key, process.env[key]);
		process.env[key] = value;
	}
	return () => {
		for (const key of saved.keys()) process.env[key] = saved.get(key);
	};
}

export function withoutTurbo(): () => void {
	const inherited = Object.entries(process.env).filter(([name]) =>
		name.startsWith("TURBO_"),
	);
	for (const [name] of inherited) delete process.env[name];
	return () => {
		for (const [name, value] of inherited) process.env[name] = value;
	};
}

export function withFetch(replacement: typeof fetch): () => void {
	const previous = globalThis.fetch;
	globalThis.fetch = replacement;
	return () => {
		globalThis.fetch = previous;
	};
}

export function quietly(run: () => void): void {
	const log = console.log;
	console.log = () => {};
	run();
	console.log = log;
}

export function inDirectory(directory: string, run: () => void): void {
	const previousCwd = process.cwd();
	process.chdir(directory);
	run();
	process.chdir(previousCwd);
}

export function frozenClock(run: () => void): void {
	const original = { now: Date.now, setTimeout: globalThis.setTimeout };
	Date.now = () => 0;
	run();
	Date.now = original.now;
	globalThis.setTimeout = original.setTimeout;
}

export function isolatedEnv(run: () => void): void {
	const snapshot = { ...process.env };
	run();
	Object.assign(process.env, snapshot);
}
