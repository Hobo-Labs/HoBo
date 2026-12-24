import type { RotationSource } from "@hobo/cd-core/escalation";
import { field, text } from "@hobo/cd-core/sources";
import type { JsonValue } from "@hobo/core";
import { parsePagerDutyId } from "./_generated/cue/pagerduty/parse.js";
import { createPagerDutyClient, type PagerDutyClientDeps } from "./client.js";
import { PagerDutyError } from "./errors.js";

const WINDOW_MS = 60_000;

function covers(entry: JsonValue, atMs: number): boolean {
	const start = text(entry, "start");
	const end = text(entry, "end");
	return (
		(start === undefined || Date.parse(start) <= atMs) &&
		(end === undefined || atMs < Date.parse(end))
	);
}

export function createPagerDutyRotation(
	d: PagerDutyClientDeps,
): RotationSource {
	const client = createPagerDutyClient(d);
	return Object.freeze({
		async onCall({ rotationId, atMs }) {
			const entries = await client.all("/oncalls", "oncalls", [
				["escalation_policy_ids[]", parsePagerDutyId(rotationId)],
				["since", new Date(atMs).toISOString()],
				["until", new Date(atMs + WINDOW_MS).toISOString()],
			]);
			const levels = new Map<string, number>();
			for (const entry of entries) {
				if (!covers(entry, atMs)) continue;
				const responderId = text(field(entry, "user"), "id");
				const level = Number(field(entry, "escalation_level"));
				if (responderId === undefined || !Number.isSafeInteger(level))
					throw new PagerDutyError(
						"pagerduty-response-invalid",
						"an on-call entry has no user or level",
					);
				levels.set(
					responderId,
					Math.min(level, levels.get(responderId) ?? level),
				);
			}
			return [...levels].map(([responderId, level]) => ({
				responderId,
				level,
			}));
		},
	} satisfies RotationSource);
}
