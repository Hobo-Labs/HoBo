import { once } from "node:events";
import { isDeepStrictEqual } from "node:util";
import type { Clock, JsonObject, JsonValue } from "@hobo/core";
import {
	type ApplicationObservation,
	type ApplicationStatus,
	applicationAlerts,
	applicationStatus,
	type SupportReports,
} from "@hobo/management/operations";

export interface ApplicationObserver {
	readonly clock: Clock;
	readonly timeoutMs?: number;
	readonly support?: {
		readonly scope: ApplicationObservation["scope"];
		readonly reports: SupportReports;
	};
	observe(signal: AbortSignal): Promise<ApplicationObservation>;
	confirm?(revision: string): Promise<boolean>;
	history?(signal: AbortSignal): Promise<readonly ApplicationObservation[]>;
}
export type ApplicationView = ApplicationStatus & {
	readonly remainingMs: number;
	readonly alerts?: ReturnType<typeof applicationAlerts> | null;
};

export async function observeApplication(observer: ApplicationObserver) {
	const signal = AbortSignal.timeout(observer.timeoutMs ?? 10_000);
	const expired = once(signal, "abort").then(() =>
		Promise.reject(signal.reason),
	);
	const [latest, history] = await Promise.all([
		Promise.race([(async () => observer.observe(signal))(), expired]),
		observer.history &&
			Promise.race([(async () => observer.history?.(signal))(), expired]).catch(
				() => null,
			),
	]);
	return { latest, history };
}

function activeAlerts(
	history: readonly ApplicationObservation[] | null,
	latest: ApplicationObservation,
	now: number,
) {
	if (!history) return null;
	try {
		return applicationAlerts([...history, latest], now);
	} catch {
		return null;
	}
}

export async function readApplication(
	observer: ApplicationObserver,
	scope: JsonObject,
	revision: JsonValue | undefined,
): Promise<ApplicationView | "denied" | null> {
	let status: ApplicationView;
	try {
		const { latest, history } = await observeApplication(observer);
		const now = Date.parse(observer.clock.now());
		const current = applicationStatus(latest, now);
		status = { ...current, remainingMs: current.expiresAtMs - now };
		if (history !== undefined)
			status = { ...status, alerts: activeAlerts(history, latest, now) };
	} catch {
		return null;
	}
	if (!isDeepStrictEqual({ ...status.scope }, { ...scope })) return "denied";
	return status.revision === revision ? status : null;
}
