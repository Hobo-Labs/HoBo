import { requireKnownFields } from "./known-fields.ts";

const milestones = [
	"review-confirmed",
	"server-ready",
	"owner-accessed",
	"model-connected",
	"first-reply",
] as const;

type FirstUseEvent = {
	kind: (typeof milestones)[number] | "cancelled" | "failed";
	elapsedMs: number;
};

const eventKinds: ReadonlySet<string> = new Set([
	...milestones,
	"cancelled",
	"failed",
]);
const eventFields: ReadonlySet<string> = new Set(["kind", "elapsedMs"]);
const actionFields: ReadonlySet<string> = new Set([
	"terminalCommands",
	"configurationEdits",
]);

export function summarizeFirstUse(
	optedIn: boolean,
	attempts: readonly (readonly FirstUseEvent[])[],
	actions: { terminalCommands: number; configurationEdits: number },
) {
	if (!optedIn) return undefined;
	requireKnownFields("first-use action", Object.keys(actions), actionFields);
	if (
		!Number.isSafeInteger(actions.terminalCommands) ||
		actions.terminalCommands < 0 ||
		!Number.isSafeInteger(actions.configurationEdits) ||
		actions.configurationEdits < 0
	) {
		throw new TypeError("Invalid first-use action counts");
	}

	const counts = { attempts: 0, completed: 0, abandoned: 0, failed: 0 };
	const timings: {
		deploymentMs: number;
		ownerWaitMs: number;
		modelSetupMs: number;
		firstReplyWaitMs: number;
		totalMs: number;
	}[] = [];
	for (const attempt of attempts) {
		const times: number[] = [];
		let lastElapsed = 0;
		let ended: FirstUseEvent["kind"] | undefined;

		for (const event of attempt) {
			requireKnownFields("first-use event", Object.keys(event), eventFields);
			if (
				!eventKinds.has(event.kind) ||
				!Number.isSafeInteger(event.elapsedMs) ||
				event.elapsedMs < lastElapsed
			) {
				throw new TypeError("Invalid first-use event");
			}
			lastElapsed = event.elapsedMs;
			if (ended) {
				if (event.kind !== ended)
					throw new TypeError("First-use attempt already ended");
				continue;
			}
			if (event.kind === "failed" || event.kind === "cancelled") {
				if (!times.length) throw new TypeError("First-use review is missing");
				ended = event.kind;
				continue;
			}
			if (event.kind === milestones[times.length - 1]) continue;
			if (event.kind !== milestones[times.length]) {
				throw new TypeError("Unexpected first-use milestone");
			}
			if (!times.length && event.elapsedMs !== 0) {
				throw new TypeError("First-use review must start at zero");
			}
			times.push(event.elapsedMs);
			if (event.kind === "first-reply") ended = event.kind;
		}
		if (!times.length || counts.completed) continue;
		counts.attempts++;
		if (ended === "first-reply") {
			const [review = 0, ready = 0, owner = 0, model = 0, reply = 0] = times;
			timings.push({
				deploymentMs: ready - review,
				ownerWaitMs: owner - ready,
				modelSetupMs: model - owner,
				firstReplyWaitMs: reply - model,
				totalMs: reply - review,
			});
			counts.completed++;
		} else if (ended === "failed") counts.failed++;
		else counts.abandoned++;
	}
	return {
		...counts,
		timings,
		zeroTerminalCommands: actions.terminalCommands === 0,
		zeroConfigurationEdits: actions.configurationEdits === 0,
	};
}
