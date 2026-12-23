import "../../../../test/setup/isolated-git-environment.ts";
import { vi } from "vitest";

const BASELINE = Symbol.for("hobo.cli-test-process-state");

interface ProcessState {
	readonly env: NodeJS.ProcessEnv;
	readonly globals: readonly (readonly [string, PropertyDescriptor])[];
}

const worker = globalThis as { [BASELINE]?: ProcessState };

function currentState(): ProcessState {
	return {
		env: { ...process.env },
		globals: Object.entries(Object.getOwnPropertyDescriptors(globalThis)),
	};
}

function restoreEnv(baseline: NodeJS.ProcessEnv): void {
	const home = process.env.HOBO_HOME;
	for (const name of Object.keys(process.env))
		if (!(name in baseline)) delete process.env[name];
	Object.assign(process.env, baseline, { HOBO_HOME: home });
}

function restoreGlobals(baseline: ProcessState["globals"]): void {
	for (const [name, before] of baseline) {
		const now = Object.getOwnPropertyDescriptor(globalThis, name);
		if (now?.value !== before.value || now?.get !== before.get)
			Object.defineProperty(globalThis, name, before);
	}
}

export function restoreProcessState(): void {
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	const baseline = worker[BASELINE];
	if (baseline === undefined) {
		worker[BASELINE] = currentState();
		return;
	}
	restoreEnv(baseline.env);
	restoreGlobals(baseline.globals);
}

restoreProcessState();
