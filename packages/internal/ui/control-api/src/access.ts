import { setTimeout as delay } from "node:timers/promises";
import { isJsonObject, isJsonString, type JsonValue } from "@hobo/core/json";
import {
	parseApplicationAccessOffer,
	parseApplicationAccessReveal,
} from "./_generated/cue/control_api/parse.js";
import type {
	ApplicationAccessOffer,
	ApplicationAccessReveal,
} from "./_generated/cue/control_api/types.js";

export type { ApplicationAccessOffer, ApplicationAccessReveal };

export type AccessRefusal =
	| "application_closed"
	| "handoff_spent"
	| "store_unavailable";

export interface ApplicationAccess {
	available(): Promise<boolean>;
	offer(): Promise<ApplicationAccessOffer | AccessRefusal>;
	redeem(handoffId: string): Promise<ApplicationAccessReveal | AccessRefusal>;
}

export async function offersAccess(
	access: ApplicationAccess,
	timeoutMs = 10_000,
) {
	return Promise.race([
		access.available(),
		delay(timeoutMs, false, { ref: false }),
	]).catch(() => false);
}

export function accessCommand(body: JsonValue | undefined) {
	if (!isJsonObject(body)) return undefined;
	const { handoffId, intent } = body;
	const fields = Object.keys(body).length;
	if (intent === "offer" && fields === 1)
		return async (access: ApplicationAccess) => {
			const offer = await access.offer();
			return isJsonString(offer) ? offer : parseApplicationAccessOffer(offer);
		};
	if (intent === "redeem" && fields === 2 && isJsonString(handoffId))
		return async (access: ApplicationAccess) => {
			const reveal = await access.redeem(handoffId);
			return isJsonString(reveal)
				? reveal
				: parseApplicationAccessReveal(reveal);
		};
	return undefined;
}
