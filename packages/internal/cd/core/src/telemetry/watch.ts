import { createHash } from "node:crypto";
import type { CdContext } from "../ports.js";
import type { AlertSeverity } from "./alerts.js";
import {
	createReleaseMonitor,
	type ReleaseMonitorOptions,
	releaseResource,
} from "./observations.js";

type Context = Pick<CdContext, "tenant" | "now" | "signal">;
type Transition = "missing" | "breach" | "recovered" | "escalated";
type State = "healthy" | "unhealthy" | "unknown" | "pending";
type Row = Readonly<{
	seq: number;
	observedAtMs: number;
	evidence: string;
	state: State;
}>;
type Reading = ReturnType<ReturnType<typeof createReleaseMonitor>["compare"]>;

function classify(result: Reading, limit: number, minimum: boolean): State {
	if (result.status !== "observed") return "unknown";
	const failures = result.pairs.map(({ candidate }) =>
		minimum ? candidate < limit : candidate > limit,
	);
	if (failures.slice(-2).every(Boolean) && failures.filter(Boolean).length >= 3)
		return "unhealthy";
	if (failures.some(Boolean)) return "pending";
	if (
		result.pairs.some(({ baseline }) =>
			minimum ? baseline < limit : baseline > limit,
		)
	)
		return "unknown";
	return "healthy";
}

export function createReleaseWatch(
	options: ReleaseMonitorOptions,
	policy: Readonly<{
		limit: number;
		severity: AlertSeverity;
		subject: string;
		cwd: string;
		maintenance: (atMs: number) => boolean;
		notify: (
			transition: Transition,
			severity: AlertSeverity,
			evidence: string,
		) => Promise<void>;
	}>,
) {
	const { limit, severity, subject, cwd, maintenance, notify } = policy;
	const { tenant, service, environment, project, layer, metric } = options;
	const camp = options.deployment?.campId;
	if (!camp || !Number.isFinite(limit) || limit < 0)
		throw new RangeError("Deployment and finite service threshold required");
	const monitor = createReleaseMonitor(options);
	const baseline = releaseResource(options, "baseline");
	const candidate = releaseResource(options, "candidate");
	if (!baseline || !candidate || !subject || !cwd)
		throw new RangeError("Missing watch authority");
	const binding = createHash("sha256")
		.update(
			JSON.stringify([
				subject,
				cwd,
				tenant,
				project,
				service,
				environment,
				camp,
				options.deployment?.stationId,
				options.deployment?.yardId,
				options.deployment?.provider,
				options.deployment?.region,
				options.deployment?.baseline.commit,
				options.deployment?.candidate.commit,
				options.deployment?.baseline.ciRun,
				options.deployment?.candidate.ciRun,
				options.deployment?.baseline.version,
				options.deployment?.candidate.version,
				options.deployment?.baseline.promotionId,
				options.deployment?.candidate.promotionId,
				options.deployment?.baseline.revision,
				options.deployment?.baseline.digest,
				options.deployment?.candidate.revision,
				options.deployment?.candidate.digest,
			]),
		)
		.digest("hex");
	const minimum =
		metric === "health" ||
		metric === "routing" ||
		metric === "business" ||
		metric === "dependency" ||
		metric === "deployment";
	const rows: Row[] = [];
	let last = -1;
	let active: Transition | undefined;
	let started = 0;
	let pending = false;
	async function evaluate(ctx: Context) {
		if (ctx.tenant !== tenant || ctx.signal?.aborted) return "denied";
		const now = ctx.now();
		if (!Number.isSafeInteger(now) || now < 0) return "invalid";
		const minute = Math.floor(now / 60000);
		if (pending || minute <= last) return "duplicate";
		const result = monitor.compare({ tenant, now: () => now });
		const state = classify(result, limit, minimum);
		const evidence = createHash("sha256")
			.update(
				JSON.stringify([
					binding,
					tenant,
					project,
					service,
					environment,
					camp,
					layer,
					metric,
					minute,
					limit,
					result,
				]),
			)
			.digest("hex");
		const row = Object.freeze({
			seq: minute + 1,
			observedAtMs: now,
			evidence,
			state,
		});
		last = minute;
		rows.push(row);
		if (rows.length > 60) rows.shift();
		const transition =
			state === "unknown"
				? "missing"
				: state === "unhealthy"
					? "breach"
					: state === "healthy" && active
						? "recovered"
						: undefined;
		if (!transition || maintenance(now)) return "suppressed";
		const next =
			transition === active && minute - started >= 5 ? "escalated" : transition;
		if (next === active || (active === "escalated" && next !== "recovered"))
			return "suppressed";
		pending = true;
		try {
			await notify(next, next === "escalated" ? "page" : severity, evidence);
			active = next === "recovered" ? undefined : next;
			started = minute;
			return next;
		} catch {
			return "unavailable";
		} finally {
			pending = false;
		}
	}
	async function health(
		request: Readonly<{
			tenant: string;
			subject: string;
			cwd: string;
			camp: string;
			after: number;
			limit: number;
			signal: AbortSignal;
		}>,
	) {
		if (
			request.signal.aborted ||
			request.tenant !== tenant ||
			request.subject !== subject ||
			request.cwd !== cwd ||
			request.camp !== camp ||
			!Number.isSafeInteger(request.after) ||
			request.after < 0 ||
			!Number.isSafeInteger(request.limit) ||
			request.limit < 1 ||
			request.limit > 25
		)
			throw new RangeError("Unavailable observation scope");
		const matches = rows.filter((row) => row.seq > request.after);
		return {
			rows: matches.slice(0, request.limit),
			more: matches.length > request.limit,
		};
	}
	return Object.freeze({
		...monitor,
		evaluate,
		health,
		binding,
		layer,
		metric,
	});
}
