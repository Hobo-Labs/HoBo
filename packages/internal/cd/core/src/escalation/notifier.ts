import type { EscalationPolicy } from "../_generated/cue/escalation/types.js";
import type { NotificationPort } from "../ports.js";
import { canonicalJson, isText, sha256Hex } from "../promotion/journal.js";
import type { Escalations } from "./engine.js";

const TITLE_RUNES = 255;
const DETAILS_RUNES = 4096;

function clip(text: string, runes: number): string {
	return [...text].slice(0, runes).join("");
}

export function createEscalationNotifier(
	d: Readonly<{
		escalations: Pick<Escalations, "open">;
		channels: ReadonlyMap<string, EscalationPolicy>;
		otherwise: NotificationPort;
	}>,
): NotificationPort {
	return Object.freeze({
		async notify(input, ctx) {
			const policy = d.channels.get(input.channel);
			if (!policy) return d.otherwise.notify(input, ctx);
			const { channel, subject, body } = input;
			const key = body.idempotencyKey;
			const identity =
				isText(key) && key !== ""
					? { channel, key }
					: { channel, subject, body };
			await d.escalations.open(
				{
					incidentId: `notification-${sha256Hex(canonicalJson(identity))}`,
					title: clip(subject === "" ? channel : subject, TITLE_RUNES),
					details: clip(canonicalJson(body), DETAILS_RUNES),
				},
				policy,
				ctx,
			);
		},
	} satisfies NotificationPort);
}
