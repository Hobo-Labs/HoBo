import { once } from "node:events";
import { isDeepStrictEqual } from "node:util";
import type { Clock, JsonObject, JsonValue } from "@hobo/core";
import {
	type ApplicationObservation,
	type ApplicationStatus,
	applicationStatus,
} from "@hobo/management/operations";

export interface ApplicationObserver {
	readonly clock: Clock;
	readonly timeoutMs?: number;
	observe(signal: AbortSignal): Promise<ApplicationObservation>;
	confirm?(revision: string): Promise<boolean>;
}
export type ApplicationView = ApplicationStatus & {
	readonly remainingMs: number;
};

export async function readApplication(
	observer: ApplicationObserver,
	scope: JsonObject,
	revision: JsonValue | undefined,
): Promise<ApplicationView | "denied" | null> {
	const signal = AbortSignal.timeout(observer.timeoutMs ?? 10_000);
	let status: ApplicationView;
	try {
		const seen = await Promise.race([
			observer.observe(signal),
			once(signal, "abort").then(() => Promise.reject(signal.reason)),
		]);
		const now = Date.parse(observer.clock.now());
		const current = applicationStatus(seen, now);
		status = { ...current, remainingMs: current.expiresAtMs - now };
	} catch {
		return null;
	}
	if (!isDeepStrictEqual({ ...status.scope }, { ...scope })) return "denied";
	return status.revision === revision ? status : null;
}
