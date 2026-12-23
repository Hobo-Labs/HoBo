import { requireKnownFields } from "./known-fields.ts";
import { type ModelPathId, modelPaths } from "./model-paths.ts";

const milestones = [
	"review-confirmed",
	"server-ready",
	"owner-accessed",
	"model-connected",
	"first-reply",
] as const;

export type ModelChoice = ModelPathId | "none";
export type ModelDeclared = {
	kind: "model-declared";
	choice: ModelChoice;
	elapsedMs: number;
};
export type FirstUseEvent =
	| {
			kind: (typeof milestones)[number] | "cancelled" | "failed";
			elapsedMs: number;
	  }
	| ModelDeclared;

const modelChoices: ReadonlySet<string> = new Set([
	...modelPaths.map(({ id }) => id),
	"none",
]);

const eventKinds: ReadonlySet<string> = new Set([
	...milestones,
	"cancelled",
	"failed",
]);
const eventFields: ReadonlySet<string> = new Set(["kind", "elapsedMs"]);
const declarationFields: ReadonlySet<string> = new Set([
	"kind",
	"choice",
	"elapsedMs",
]);
const actionFields: ReadonlySet<string> = new Set([
	"terminalCommands",
	"configurationEdits",
]);

function lastDeclaration(attempt: readonly FirstUseEvent[]) {
	let last: { choice: ModelChoice; elapsedMs: number } | undefined;
	let started = false;
	for (const event of attempt) {
		if (event.kind !== "model-declared") {
			started = true;
			continue;
		}
		if (started) throw new TypeError("Model choice must precede the review");
		requireKnownFields("model choice", Object.keys(event), declarationFields);
		if (
			!modelChoices.has(event.choice) ||
			!Number.isSafeInteger(event.elapsedMs) ||
			event.elapsedMs < (last?.elapsedMs ?? 0)
		)
			throw new TypeError("Invalid model choice");
		last = { choice: event.choice, elapsedMs: event.elapsedMs };
	}
	return last;
}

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
	const modelChecks: { choice: ModelChoice; elapsedMs: number }[] = [];
	for (const attempt of attempts) {
		const declared = lastDeclaration(attempt);
		const times: number[] = [];
		let lastElapsed = 0;
		let ended: FirstUseEvent["kind"] | undefined;

		for (const event of attempt) {
			if (event.kind === "model-declared") continue;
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
		if (counts.completed) continue;
		if (declared) modelChecks.push(declared);
		if (!times.length) continue;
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
		modelChecks,
		timings,
		zeroTerminalCommands: actions.terminalCommands === 0,
		zeroConfigurationEdits: actions.configurationEdits === 0,
	};
}
