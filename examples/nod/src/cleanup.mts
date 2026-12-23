import { rmSync } from "node:fs";
import { constants } from "node:os";

const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const pending = new Set<() => void>();

function interrupted(signal: (typeof signals)[number]) {
	for (const cleanUp of [...pending].reverse()) cleanUp();
	process.exit(128 + constants.signals[signal]);
}

export function whenInterrupted(cleanUp: () => void) {
	if (!pending.size)
		for (const signal of signals) process.on(signal, interrupted);
	pending.add(cleanUp);
	return () => {
		pending.delete(cleanUp);
		if (!pending.size)
			for (const signal of signals) process.off(signal, interrupted);
	};
}

export function removeWhenInterrupted(path: string) {
	return whenInterrupted(() =>
		rmSync(path, { recursive: true, force: true, maxRetries: 5 }),
	);
}
