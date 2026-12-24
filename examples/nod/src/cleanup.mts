import { rmSync } from "node:fs";
import { constants } from "node:os";

const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const pending = new Set<() => void>();

function stop(status: number) {
	for (const cleanUp of [...pending].reverse()) cleanUp();
	process.exit(status);
}

function interrupted(signal: (typeof signals)[number]) {
	stop(128 + constants.signals[signal]);
}

function abandoned() {
	stop(1);
}

export function whenInterrupted(cleanUp: () => void) {
	if (!pending.size) {
		for (const signal of signals) process.on(signal, interrupted);
		process.on("disconnect", abandoned);
	}
	pending.add(cleanUp);
	if (process.connected === false) abandoned();
	return () => {
		pending.delete(cleanUp);
		if (pending.size) return;
		for (const signal of signals) process.off(signal, interrupted);
		process.off("disconnect", abandoned);
	};
}

export function removeWhenInterrupted(path: string) {
	return whenInterrupted(() =>
		rmSync(path, { recursive: true, force: true, maxRetries: 5 }),
	);
}
