import { readFile } from "node:fs/promises";

import {
	type ParsedMoveRecord,
	parseMoveRecord,
} from "./_generated/cue/nod_move/parse.js";
import type { MoveRecord } from "./_generated/cue/nod_move/types.js";

export interface MoveFinding {
	readonly id: string;
	readonly instruction: string;
}

export function summarizeMoveProbes(text: string) {
	const samples = text
		.trim()
		.split(/\r?\n/u)
		.map((line) => {
			const match = /^([0-9]{1,16}),(reachable|unreachable)$/u.exec(line);
			const elapsedMs = Number(match?.[1]);
			if (!match || !Number.isSafeInteger(elapsedMs)) {
				throw new TypeError("Expected elapsed milliseconds and reachability");
			}
			return { elapsedMs, reachable: match[2] === "reachable" };
		});
	for (let index = 1; index < samples.length; index++) {
		const before = samples[index - 1];
		const after = samples[index];
		if (!before || !after || after.elapsedMs <= before.elapsedMs) {
			throw new TypeError("Probe samples must be ordered and unique");
		}
	}

	const outages: { first: number; last: number }[] = [];
	for (const [index, sample] of samples.entries()) {
		const open = outages.at(-1);
		if (sample.reachable) continue;
		if (open?.last === index - 1) open.last = index;
		else outages.push({ first: index, last: index });
	}
	if (outages.length === 0)
		return { probes: samples.length, status: "no-failed-probe" } as const;

	const at = (index: number) => samples[index]?.elapsedMs;
	let downtimeLowerMs = 0;
	let downtimeUpperMs: number | undefined = 0;
	for (const { first, last } of outages) {
		downtimeLowerMs += (at(last) ?? 0) - (at(first) ?? 0);
		const before = at(first - 1);
		const after = at(last + 1);
		downtimeUpperMs =
			downtimeUpperMs === undefined ||
			before === undefined ||
			after === undefined
				? undefined
				: downtimeUpperMs + after - before;
	}
	const observed = {
		probes: samples.length,
		failedProbes: samples.filter(({ reachable }) => !reachable).length,
		downtimeLowerMs,
	};
	if (downtimeUpperMs === undefined)
		return { ...observed, status: "interruption-unbounded" } as const;
	return {
		...observed,
		status:
			outages.length === 1 ? "interruption-observed" : "multiple-interruptions",
		downtimeUpperMs,
	} as const;
}

const unknown = "unknown";

function hourlyCharge(elapsedMs: number, microsPerHour: number) {
	const hourMs = 3_600_000n;
	return Number(
		(BigInt(elapsedMs) * BigInt(microsPerHour) + hourMs - 1n) / hourMs,
	);
}

function overlapCost(overlap: MoveRecord["overlap"]) {
	if (
		!overlap ||
		overlap.sourceMicrosPerHour === null ||
		overlap.destinationMicrosPerHour === null
	)
		return unknown;
	const sourceMicros = hourlyCharge(
		overlap.elapsedMs,
		overlap.sourceMicrosPerHour,
	);
	const destinationMicros = hourlyCharge(
		overlap.elapsedMs,
		overlap.destinationMicrosPerHour,
	);
	return {
		elapsedMs: overlap.elapsedMs,
		sourceMicros,
		destinationMicros,
		totalMicros: sourceMicros + destinationMicros,
	};
}

function withoutMatches(
	actions: readonly string[],
	matches: readonly string[],
) {
	const unmatched = [...matches];
	return actions.filter((action) => {
		const index = unmatched.indexOf(action);
		if (index === -1) return true;
		unmatched.splice(index, 1);
		return false;
	});
}

function compareActions(actions: MoveRecord["actions"]) {
	if (!actions) return { missed: unknown, unexpected: unknown } as const;
	return {
		missed: withoutMatches(actions.due, actions.ran),
		unexpected: withoutMatches(actions.ran, actions.due),
	};
}

function measureDowntime(probes: string) {
	const summary = summarizeMoveProbes(probes);
	return {
		probes: summary.probes,
		status: summary.status,
		lowerMs: "downtimeLowerMs" in summary ? summary.downtimeLowerMs : unknown,
		upperMs: "downtimeUpperMs" in summary ? summary.downtimeUpperMs : unknown,
	} as const;
}

function measureMove(probes: string, record: MoveRecord) {
	const { writes, workspace } = record;
	const readBack = new Set(writes?.readBack);
	return {
		inaccessible: measureDowntime(probes),
		approvedDowntimeMs: record.approvedDowntimeMs ?? unknown,
		transferredBytes: record.transferredBytes ?? unknown,
		acknowledgedWrites: writes?.acknowledged.length ?? unknown,
		lastCommitted: writes?.acknowledged.at(-1) ?? unknown,
		lostWrites:
			writes?.acknowledged.filter((digest) => !readBack.has(digest)) ?? unknown,
		workspaceMatches: workspace
			? workspace.source === workspace.destination
			: unknown,
		vaultReadable: record.vaultReadable ?? unknown,
		activeSchedulers: record.activeSchedulers ?? unknown,
		actions: compareActions(record.actions),
		overlapCost: overlapCost(record.overlap),
	} as const;
}

type Measurements = ReturnType<typeof measureMove>;

function downtimeFinding({
	inaccessible: { lowerMs, upperMs },
	approvedDowntimeMs,
}: Measurements): MoveFinding | undefined {
	if (approvedDowntimeMs === unknown) return undefined;
	if (lowerMs !== unknown && lowerMs > approvedDowntimeMs)
		return {
			id: "inaccessible",
			instruction: `Nod was unreachable for at least ${lowerMs} ms, over the approved ${approvedDowntimeMs} ms. Review the move with the owner.`,
		};
	if (upperMs !== unknown && upperMs > approvedDowntimeMs)
		return {
			id: "inaccessible",
			instruction: `Nod may have been unreachable for ${upperMs} ms, over the approved ${approvedDowntimeMs} ms. Probe more often in the next rehearsal, or review the limit with the owner.`,
		};
	return undefined;
}

function findFailures(measured: Measurements) {
	const failures: MoveFinding[] = [];
	const fail = (id: string, instruction: string) =>
		failures.push({ id, instruction });
	const downtime = downtimeFinding(measured);
	if (downtime) failures.push(downtime);
	if (measured.lostWrites !== unknown && measured.lostWrites.length > 0)
		fail(
			"lostWrites",
			"Stop writes on both hosts. Recover the listed writes from the copy that still holds them before anyone uses Nod again.",
		);
	if (measured.workspaceMatches === false)
		fail(
			"workspaceMatches",
			"Copy the workspace again from the retained source and compare the checksums.",
		);
	if (measured.vaultReadable === false)
		fail(
			"vaultReadable",
			"Restore the original Vault key. Without it the saved credentials cannot be read.",
		);
	if (measured.activeSchedulers !== unknown && measured.activeSchedulers !== 1)
		fail(
			"activeSchedulers",
			"Leave exactly one installation running its schedules.",
		);
	if (
		measured.actions.unexpected !== unknown &&
		measured.actions.unexpected.length > 0
	)
		fail(
			"actions.unexpected",
			"Check for a second scheduler. Ask the owner to check what the listed actions did, because they cannot be undone here.",
		);
	return failures;
}

function findUnknowns(measured: Measurements) {
	const { inaccessible, actions, ...rest } = measured;
	return Object.entries({
		...rest,
		"inaccessible.upperMs": inaccessible.upperMs,
		"actions.missed": actions.missed,
		"actions.unexpected": actions.unexpected,
	})
		.filter(([, value]) => value === unknown)
		.map(([name]) => name)
		.sort();
}

export function reportMove(probes: string, record: ParsedMoveRecord) {
	const measured = measureMove(probes, record);
	const failures = findFailures(measured);
	const unmeasured = findUnknowns(measured);
	const verdict = failures.length
		? "failed"
		: unmeasured.length
			? "incomplete"
			: "passed";
	return { verdict, failures, unmeasured, ...measured } as const;
}

async function loadEvidence(probesPath: string, recordPath: string) {
	try {
		const probes = await readFile(probesPath, "utf8");
		summarizeMoveProbes(probes);
		const record = parseMoveRecord(
			JSON.parse(await readFile(recordPath, "utf8")),
		);
		return { probes, record };
	} catch (error) {
		console.error(
			error instanceof TypeError
				? error.message
				: "Could not read the probe file and the move record.",
		);
		return undefined;
	}
}

if (import.meta.main) {
	const [probes, record, ...rest] = process.argv.slice(2);
	const complete = probes && record && !rest.length;
	if (!complete)
		console.error("Provide one probe file and one JSON move record.");
	const evidence = complete ? await loadEvidence(probes, record) : undefined;
	if (evidence) {
		const report = reportMove(evidence.probes, evidence.record);
		console.log(JSON.stringify(report, null, "\t"));
		process.exitCode = report.verdict === "passed" ? 0 : 1;
	} else process.exitCode = 2;
}
