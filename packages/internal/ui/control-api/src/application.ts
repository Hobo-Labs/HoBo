import { isDeepStrictEqual } from "node:util";
import type { Clock, JsonObject, JsonValue } from "@hobo/core";
import {
	type ApplicationObservation,
	type ApplicationStatus,
	applicationStatus,
} from "@hobo/management/operations";

export interface ApplicationObserver {
	readonly clock: Clock;
	observe(): Promise<ApplicationObservation>;
}

export async function readApplication(
	observer: ApplicationObserver,
	scope: JsonObject,
	revision: JsonValue | undefined,
): Promise<ApplicationStatus | "denied" | null> {
	let status: ApplicationStatus;
	try {
		status = applicationStatus(
			await observer.observe(),
			Date.parse(observer.clock.now()),
		);
	} catch {
		return null;
	}
	if (!isDeepStrictEqual({ ...status.scope }, { ...scope })) return "denied";
	return status.revision === revision ? status : null;
}
