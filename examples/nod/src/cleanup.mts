import { rmSync } from "node:fs";
import { constants } from "node:os";

const pending = new Set<string>();

function interrupted(signal: "SIGINT" | "SIGTERM") {
	for (const path of pending) rmSync(path, { recursive: true, force: true });
	process.exit(128 + constants.signals[signal]);
}

export function removeWhenInterrupted(path: string) {
	if (!pending.size) {
		process.on("SIGINT", interrupted);
		process.on("SIGTERM", interrupted);
	}
	pending.add(path);
	return () => {
		pending.delete(path);
		if (pending.size) return;
		process.off("SIGINT", interrupted);
		process.off("SIGTERM", interrupted);
	};
}
