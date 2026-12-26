import { readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

export const COMPONENTIZE_TIMEOUT_MS = 180_000;

function hasCode(error: Error, code: string) {
	return "code" in error && error.code === code;
}

function claimState(path: string): "active" | "stale" | "released" {
	try {
		const age = Date.now() - statSync(path).mtimeMs;
		if (age > COMPONENTIZE_TIMEOUT_MS) return "stale";
		const pid = Number(readFileSync(path, "utf8"));
		if (!Number.isSafeInteger(pid) || pid <= 0)
			return age < 100 ? "active" : "stale";
		process.kill(pid, 0);
		return "active";
	} catch (error) {
		if (error instanceof Error && hasCode(error, "ENOENT")) return "released";
		return error instanceof Error && !hasCode(error, "ESRCH")
			? "active"
			: "stale";
	}
}

export async function withComponentClaim<T>(
	path: string,
	cached: () => T | undefined,
	build: () => Promise<T>,
): Promise<T> {
	const deadline = performance.now() + COMPONENTIZE_TIMEOUT_MS;
	for (;;) {
		try {
			writeFileSync(path, String(process.pid), { flag: "wx" });
			break;
		} catch (error) {
			if (!(error instanceof Error) || !hasCode(error, "EEXIST")) throw error;
		}
		const state = claimState(path);
		if (performance.now() >= deadline || state === "stale")
			return cached() ?? build();
		if (state === "released") continue;
		await delay(50);
		const hit = cached();
		if (hit !== undefined) return hit;
	}
	try {
		return cached() ?? (await build());
	} finally {
		rmSync(path, { force: true });
	}
}
