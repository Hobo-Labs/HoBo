import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
	parseApplicationAlert,
	parseApplicationObservation,
} from "../_generated/cue/management/parse.js";
import type {
	ApplicationAlert,
	ApplicationObservation,
} from "../_generated/cue/management/types.js";
import { diskFull } from "./application.js";

type Condition = ApplicationAlert["condition"];
type Observed = Parameters<typeof parseApplicationObservation>[0];

const observationLimit = 100_000;
const actions = {
	disk: "Free space on the data volume or plan a larger one. Keep the current volume until its copy is verified.",
	reachability:
		"Check that the host is on and connected and that its address belongs to this installation, then refresh.",
	backup:
		"Check the backup destination and run the backup again. The last verified backup is kept.",
} satisfies Record<Condition, string>;
const conditions = ["disk", "reachability", "backup"] as const;

function unreachable({ install, reachability }: ApplicationObservation) {
	if (install === "stopped" || reachability === "reachable") return false;
	return install === "starting" || reachability === "unknown"
		? undefined
		: true;
}

function failing(seen: ApplicationObservation, condition: Condition) {
	switch (condition) {
		case "disk":
			return diskFull(seen.disk);
		case "reachability":
			return unreachable(seen);
		case "backup":
			return seen.backup === undefined ? undefined : seen.backup === "failed";
	}
}

function opened(
	{ scope, observedAtMs }: ApplicationObservation,
	condition: Condition,
) {
	const { tenant, project, environment, resource } = scope;
	const alertId = createHash("sha256")
		.update(
			JSON.stringify([
				tenant,
				project,
				environment,
				resource,
				condition,
				observedAtMs,
			]),
		)
		.digest("hex")
		.slice(0, 24);
	return {
		alertId,
		condition,
		openedAtMs: observedAtMs,
		lastSeenAtMs: observedAtMs,
		failures: 0,
	};
}

export function applicationHistory(history: Iterable<Observed>, now: number) {
	const observations = new Map<string, ApplicationObservation>();
	let scope: ApplicationObservation["scope"] | undefined;
	let count = 0;
	for (const input of history) {
		if (++count > observationLimit)
			throw new Error("Application history exceeds the observation limit");
		const seen = parseApplicationObservation(input);
		scope ??= seen.scope;
		if (!isDeepStrictEqual(seen.scope, scope))
			throw new Error("Application history mixes deployments");
		if (seen.observedAtMs <= now)
			observations.set(
				JSON.stringify([seen.observedAtMs, seen.evidenceRef]),
				seen,
			);
	}
	return [...observations.values()].sort(
		(a, b) =>
			a.observedAtMs - b.observedAtMs ||
			(a.evidenceRef < b.evidenceRef ? -1 : 1),
	);
}

export function applicationAlerts(
	history: Iterable<Observed>,
	now: number,
): readonly (ApplicationAlert & { readonly action: string })[] {
	const active = new Map<Condition, ApplicationAlert>();
	for (const seen of applicationHistory(history, now))
		for (const condition of conditions) {
			const verdict = failing(seen, condition);
			if (verdict === false) active.delete(condition);
			if (!verdict) continue;
			const alert = active.get(condition) ?? opened(seen, condition);
			active.set(condition, {
				...alert,
				lastSeenAtMs: seen.observedAtMs,
				failures: alert.failures + 1,
			});
		}
	return conditions.flatMap((condition) => {
		const alert = active.get(condition);
		return alert
			? [{ ...parseApplicationAlert(alert), action: actions[condition] }]
			: [];
	});
}

export type { ApplicationAlert };
