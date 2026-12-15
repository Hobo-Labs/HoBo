import { createHash } from "node:crypto";
import type { EventEnvelope, EventPosition } from "@hobo/core";
import { isJsonObject, objectAt, stringAt } from "../freight/json.js";
import type { CdBase, CdContext, OtelMetricPoint, OtelSpan } from "../ports.js";
import { CD_METRICS } from "./semconv.js";

const decisions = new Map([
	["source.ArtifactDiscovered", "discovered"],
	["source.ResolutionVerified", "verified"],
	["source.ResolutionPending", "pending"],
	["release.Recorded", "eligible"],
	["release.Withdrawn", "withdrawn"],
	["release.OperationIntent", "intent"],
	["release.OperationAccepted", "accepted"],
	["release.OperationUncertain", "uncertain"],
	["release.OperationCancelled", "cancelled"],
	["release.RecoveryRequested", "recovery"],
	["release.PlanAccepted", "plan"],
	["release.DriftDetected", "drift"],
	["release.DuplicateSuppressed", "duplicate"],
	["release.TrustRefused", "trust_refused"],
]);
const maxPending = 1024;
type Clock = "ingest" | "approval" | "provider" | "stop";
type Alarm = "uncertain" | "missed" | "unauthorized";
export type ReleaseCohort = Readonly<{
	enabled: boolean;
	assigned: number;
	exposed?: number;
}>;
export type ReleaseSignalOptions = Readonly<{
	diagnostics?: (ctx: CdContext) => Promise<boolean>;
	cohorts?: (ctx: CdContext) => Promise<readonly ReleaseCohort[]>;
	verificationIntervalMs?: number;
}>;
const opaque = (input: string, size: number) =>
	createHash("sha256").update(input).digest("hex").slice(0, size);

export function createReleaseSignals(
	d: CdBase,
	options: ReleaseSignalOptions = {},
) {
	let cursor: EventPosition | undefined;
	let refreshing = Promise.resolve();
	const pending = new Map<string, number>();
	const timers = new Map<string, number>();
	const alarms = new Map<Alarm, Map<string, number>>([
		["uncertain", new Map()],
		["missed", new Map()],
		["unauthorized", new Map()],
	]);
	const active = new Set<Alarm>();
	const samples: OtelMetricPoint[] = [];
	const spans: OtelSpan[] = [];
	const interval = options.verificationIntervalMs ?? 30000;
	if (!Number.isSafeInteger(interval) || interval <= 0)
		throw new RangeError("Invalid verification interval");
	function add(key: string, delta = 1) {
		pending.set(key, (pending.get(key) ?? 0) + delta);
	}
	function mark(
		keys: Map<string, number> | undefined,
		key: string,
		time: number,
	) {
		if (!keys || keys.has(key)) return;
		if (keys.size >= maxPending) {
			add("dropped");
			return;
		}
		keys.set(key, time);
	}
	function sample(name: string, value: number, atMs: number, unit: string) {
		if (samples.length >= maxPending) {
			add("dropped");
			return;
		}
		samples.push({
			name,
			value,
			atMs,
			unit,
			kind: "histogram",
			attributes: {},
		});
	}
	function timing(clock: Clock, key: string, atMs: number, finish: boolean) {
		if (!key) return;
		const id = `${clock}:${key}`;
		if (!finish) {
			mark(timers, id, atMs);
			return;
		}
		const from = timers.get(id);
		timers.delete(id);
		if (from !== undefined && from <= atMs)
			sample(CD_METRICS[clock], (atMs - from) / 1000, atMs, "s");
	}
	function alarm(name: Alarm, key: string, due: number | undefined) {
		const conditions = alarms.get(name);
		if (due === undefined) conditions?.delete(key);
		else mark(conditions, key, due);
	}
	function observe(e: EventEnvelope, diagnostics: boolean) {
		const at = Date.parse(e.ts);
		if (
			!Number.isSafeInteger(at) ||
			e.v !== 1 ||
			e.tenant !== d.tenant ||
			!isJsonObject(e.data)
		)
			return;
		const data = e.data;
		const op = stringAt(data, "operationId") ?? e.streamId;
		const plan = stringAt(data, "planDigest") ?? e.streamId;
		const step = `${plan}:${stringAt(data, "stepId") ?? ""}`;
		let decision = decisions.get(e.type);
		switch (e.type) {
			case "release.CommandDecided": {
				const result = objectAt(data, "response");
				if (stringAt(result, "decision") === "denied")
					decision = [
						"UNTRUSTED",
						"INTEGRITY_MISMATCH",
						"INSUFFICIENT_EVIDENCE",
					].includes(stringAt(result, "reason") ?? "")
						? "trust_refused"
						: "refused";
				break;
			}
			case "release.OperationIntent":
				timing("provider", op, at, false);
				break;
			case "release.OperationUncertain":
				alarm("uncertain", op, at + 300000);
				break;
			case "release.OperationAccepted":
			case "release.OperationCancelled":
				alarm("uncertain", op, undefined);
				timing("provider", op, at, true);
				if (e.type === "release.OperationAccepted")
					timing("approval", plan, at, true);
				break;
			case "release.StepObserved": {
				const status = stringAt(data, "status");
				alarm("missed", step, undefined);
				if (status === "PENDING") alarm("missed", step, at + 2 * interval);
				if (status === "HEALTH_BREACH") timing("stop", plan, at, false);
				decision =
					status === "READY"
						? "ready"
						: status === "HEALTH_BREACH"
							? "breach"
							: "hold";
				break;
			}
			case "release.ControlChanged":
				if (data.paused === true) {
					timing("stop", plan, at, true);
					decision = "paused";
				} else if (data.paused === false) decision = "resumed";
				break;
			case "release.DriftDetected":
				if (data.authorized === false) alarm("unauthorized", step, at);
				break;
			case "release.DriftResolved":
				alarm("unauthorized", step, undefined);
				decision = "resolved";
				break;
			case "release.PlanAccepted":
				timing("approval", plan, at, false);
				break;
			case "release.Recorded":
				timing("ingest", stringAt(data, "releaseId") ?? "", at, true);
				break;
			case "release.IntakeStarted":
				timing("ingest", stringAt(data, "releaseId") ?? "", at, false);
				break;
		}
		if (!decision) return;
		add(decision);
		if (!diagnostics) return;
		if (spans.length >= maxPending) {
			add("dropped");
			return;
		}
		spans.push({
			name: "hobo.cd.release",
			kind: "internal",
			status: "unset",
			startMs: at,
			endMs: at,
			traceId: opaque(JSON.stringify([e.tenant, plan]), 32),
			spanId: opaque(JSON.stringify([e.tenant, e.id]), 16),
			attributes: {
				decision,
				"hobo.event.link": opaque(JSON.stringify([e.tenant, e.id]), 32),
			},
		});
	}
	function flush(atMs: number) {
		const result = samples.splice(0);
		for (const [alarmName, conditions] of alarms) {
			const firing = [...conditions.values()].some((due) => atMs >= due);
			if (firing === active.has(alarmName)) continue;
			if (firing) active.add(alarmName);
			else active.delete(alarmName);
			result.push({
				name: CD_METRICS.releaseAlert,
				kind: "gauge",
				atMs,
				value: Number(firing),
				unit: "1",
				attributes: { condition: alarmName },
			});
		}
		for (const [decision, value] of pending)
			result.push({
				name: CD_METRICS.releaseDecision,
				kind: "counter",
				atMs,
				value,
				unit: "{decision}",
				attributes: { decision },
			});
		pending.clear();
		return { points: result, spans: spans.splice(0) };
	}
	async function read(ctx: CdContext) {
		if (ctx.tenant !== d.tenant)
			throw new Error("Release signal scope mismatch");
		const authorized = (await options.diagnostics?.(ctx)) === true;
		const cohorts = (await options.cohorts?.(ctx)) ?? [];
		const scope =
			cursor === undefined
				? { tenant: d.tenant }
				: { tenant: d.tenant, after: cursor };
		try {
			for await (const { event, position } of d.store.readAll(scope)) {
				if (cursor !== undefined && position <= cursor) continue;
				observe(event, authorized);
				cursor = position;
			}
		} catch {
			spans.length = 0;
			throw new Error("Release journal unavailable");
		}
		const at = ctx.now();
		let total = 0;
		let exposed = 0;
		for (const group of cohorts) {
			if (!group.enabled) continue;
			if (
				group.exposed === undefined ||
				!Number.isSafeInteger(group.assigned) ||
				group.assigned < 1 ||
				!Number.isSafeInteger(group.exposed) ||
				group.exposed < 0 ||
				group.exposed > group.assigned
			) {
				add("unknown");
				continue;
			}
			total += group.assigned;
			exposed += group.exposed;
		}
		if (total > 0) sample(CD_METRICS.releaseExposure, exposed / total, at, "1");
		return flush(at);
	}
	return {
		collect(ctx: CdContext) {
			const next = refreshing.then(() => read(ctx));
			refreshing = next.then(
				() => undefined,
				() => undefined,
			);
			return next;
		},
		lost(count: number) {
			if (Number.isSafeInteger(count) && count > 0) add("dropped", count);
		},
	};
}
