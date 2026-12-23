import { requireKnownFields } from "./known-fields.ts";

type Observation = {
	slot: number;
	visitToApprovalMs: number;
	readyMs: number | null;
	accessMs: number | null;
	modelMs: number | null;
	replyMs: number | null;
	retries: number;
	outcome:
		| "useful"
		| "coached"
		| "unhelpful"
		| "timeout"
		| "abandoned"
		| "failed";
	terminalCommands: number;
	configurationEdits: number;
	reopened: boolean;
	understoodEstimate: boolean;
	cleanedUp: boolean;
	criticalIncident: boolean;
};

const observationFields: ReadonlySet<string> = new Set([
	"slot",
	"visitToApprovalMs",
	"readyMs",
	"accessMs",
	"modelMs",
	"replyMs",
	"retries",
	"outcome",
	"terminalCommands",
	"configurationEdits",
	"reopened",
	"understoodEstimate",
	"cleanedUp",
	"criticalIncident",
] satisfies (keyof Observation)[]);

const answers: ReadonlySet<boolean> = new Set([true, false]);
const cohortFields: ReadonlySet<string> = new Set([
	"withdrawals",
	"criticalIncident",
]);

function distribution(samples: (number | null)[]) {
	const times = samples.filter((value) => value !== null).sort((a, b) => a - b);
	const count = times.length;
	if (!count) return { count, medianMs: null, p90Ms: null };
	const lower = times[Math.floor((count - 1) / 2)];
	const upper = times[Math.floor(count / 2)];
	const p90Ms = times[Math.ceil(count * 0.9) - 1];
	if (lower === undefined || upper === undefined || p90Ms === undefined)
		throw new Error("Missing timing");
	return { count, medianMs: lower + (upper - lower) / 2, p90Ms };
}

function validCount(value: number) {
	return Number.isSafeInteger(value) && value >= 0;
}

export function summarizePilot(
	rows: readonly Observation[],
	cohort: { withdrawals: number; criticalIncident: boolean },
) {
	requireKnownFields("pilot cohort", Object.keys(cohort), cohortFields);
	if (!validCount(cohort.withdrawals) || !answers.has(cohort.criticalIncident))
		throw new TypeError("Invalid cohort");
	const slots = new Set<number>();
	const outcomes = {
		useful: 0,
		coached: 0,
		unhelpful: 0,
		timeout: 0,
		abandoned: 0,
		failed: 0,
	};
	let independentReplies = 0;
	let retries = 0;
	for (const row of rows) {
		requireKnownFields(
			"pilot observation",
			Object.keys(row),
			observationFields,
		);
		if (
			!Number.isInteger(row.slot) ||
			row.slot < 1 ||
			row.slot > 10 ||
			slots.has(row.slot)
		)
			throw new TypeError("Expected one observation per pilot slot");
		slots.add(row.slot);
		if (
			![
				row.visitToApprovalMs,
				row.retries,
				row.terminalCommands,
				row.configurationEdits,
			].every(validCount) ||
			![
				row.reopened,
				row.understoodEstimate,
				row.cleanedUp,
				row.criticalIncident,
			].every((value) => answers.has(value)) ||
			!Object.hasOwn(outcomes, row.outcome)
		)
			throw new TypeError("Invalid observation");
		let previous: number | null = 0;
		for (const time of [row.readyMs, row.accessMs, row.modelMs, row.replyMs]) {
			if (
				time !== null &&
				(previous === null || !validCount(time) || time < previous)
			)
				throw new TypeError("Invalid milestone order");
			previous = time;
		}
		const replied = ["useful", "coached", "unhelpful"].includes(row.outcome);
		if (
			replied !== (row.replyMs !== null) ||
			!validCount(row.visitToApprovalMs + (row.replyMs ?? 0))
		)
			throw new TypeError("Inconsistent reply");
		outcomes[row.outcome]++;
		retries += row.retries;
		if (
			row.outcome === "useful" &&
			row.replyMs !== null &&
			row.replyMs <= 600000 &&
			!row.terminalCommands &&
			!row.configurationEdits
		)
			independentReplies++;
	}
	const halt =
		cohort.criticalIncident || rows.some((row) => row.criticalIncident);
	return {
		halt,
		observed: slots.size,
		target: 10,
		withdrawals: cohort.withdrawals,
		independentReplies,
		outcomes,
		retries,
		reopened: rows.filter((row) => row.reopened).length,
		understoodEstimate: rows.filter((row) => row.understoodEstimate).length,
		cleanedUp: rows.filter((row) => row.cleanedUp).length,
		terminalUsers: rows.filter((row) => row.terminalCommands > 0).length,
		configurationUsers: rows.filter((row) => row.configurationEdits > 0).length,
		ready: distribution(rows.map((row) => row.readyMs)),
		access: distribution(rows.map((row) => row.accessMs)),
		model: distribution(rows.map((row) => row.modelMs)),
		reply: distribution(rows.map((row) => row.replyMs)),
		visitToReply: distribution(
			rows.map((row) =>
				row.replyMs === null ? null : row.visitToApprovalMs + row.replyMs,
			),
		),
	};
}
