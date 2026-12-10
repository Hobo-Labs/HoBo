/* oxlint-disable anti-slop/no-runtime-typeof */
import {
	parseIntervalCronSpec,
	parseIsoInstant,
	parseScheduleId,
	type ScheduleOutcome,
	type SchedulerPort,
} from "@hobo/core";
import type * as Wit from "@hobo/runtime-wit/scheduler";
import { isJsonBigInt } from "./json.js";
import { synchronousResult } from "./synchronous-result.js";

export interface SchedulerWitHost {
	readonly every: typeof Wit.every;
	readonly cron: typeof Wit.cron;
	readonly revoke: () => void;
}

export function createSchedulerWitHost(
	port: SchedulerPort,
	options: Readonly<{
		maxInFlight: number;
		timeoutMs: number;
		verify: (scheduleId: string) => boolean;
	}>,
): SchedulerWitHost {
	const { maxInFlight, timeoutMs, verify } = options;
	const every = port.every;
	const invoke = every.bind(port);
	if (
		!Number.isSafeInteger(maxInFlight) ||
		maxInFlight < 1 ||
		maxInFlight > 128 ||
		!Number.isSafeInteger(timeoutMs) ||
		timeoutMs < 1 ||
		timeoutMs > 60_000
	) {
		throw new RangeError("invalid scheduler host limits");
	}
	let active = 0;
	let revoked = false;
	let quarantined = false;
	const permitted = (id: string): boolean => {
		try {
			if (revoked || quarantined || port.every !== every) return false;
			const decision: unknown = synchronousResult(verify(id));
			if (
				(typeof decision === "object" && decision !== null) ||
				typeof decision === "function"
			)
				quarantined = true;
			return decision === true && port.every === every;
		} catch {
			return false;
		}
	};
	const unknown = (id: string): Wit.ScheduleOutcome => ({
		tag: "unknown",
		val: id,
	});
	const translate = (
		id: string,
		everyMs: number,
		outcome: ScheduleOutcome,
	): Wit.ScheduleOutcome => {
		try {
			if (!permitted(id)) return unknown(id);
			if (outcome.tag === "denied") {
				if (
					[
						"invalid-argument",
						"conflict",
						"unsupported",
						"unavailable",
					].includes(outcome.val)
				)
					return outcome;
				return unknown(id);
			}
			if (outcome.tag !== "ok") return unknown(id);
			const schedule = outcome.val;
			if (
				schedule.scheduleId !== id ||
				schedule.everyMs !== everyMs ||
				(schedule.deduped !== true && schedule.deduped !== false)
			)
				return unknown(id);
			parseIsoInstant(schedule.nextFireAt);
			return {
				tag: "ok",
				val: {
					scheduleId: id,
					everyMs: BigInt(everyMs),
					nextFireAt: schedule.nextFireAt,
					deduped: schedule.deduped,
				},
			};
		} catch {
			return unknown(id);
		}
	};
	return Object.freeze({
		async every(request: Wit.EveryRequest): Promise<Wit.ScheduleOutcome> {
			let id: ReturnType<typeof parseScheduleId>;
			let spec: ReturnType<typeof parseIntervalCronSpec>;
			try {
				if (
					!isJsonBigInt(request.everyMs) ||
					(request.startAtMs !== undefined &&
						!isJsonBigInt(request.startAtMs)) ||
					(request.jitterMs !== undefined && !isJsonBigInt(request.jitterMs)) ||
					request.scheduleId.length > 256 ||
					request.everyMs > BigInt(Number.MAX_SAFE_INTEGER) ||
					(request.startAtMs !== undefined &&
						request.startAtMs > BigInt(Number.MAX_SAFE_INTEGER)) ||
					(request.jitterMs !== undefined &&
						request.jitterMs > BigInt(Number.MAX_SAFE_INTEGER)) ||
					request.everyMs < 0n ||
					(request.startAtMs !== undefined && request.startAtMs < 0n) ||
					(request.jitterMs !== undefined && request.jitterMs < 0n)
				)
					return { tag: "denied", val: "invalid-argument" };
				id = parseScheduleId(request.scheduleId);
				spec = parseIntervalCronSpec({
					every_ms: Number(request.everyMs),
					...(request.startAtMs !== undefined
						? { start_at_ms: Number(request.startAtMs) }
						: undefined),
				});
				if (request.jitterMs !== undefined && request.jitterMs !== 0n)
					return { tag: "denied", val: "unsupported" };
			} catch {
				return { tag: "denied", val: "invalid-argument" };
			}
			if (!permitted(id) || active >= maxInFlight)
				return { tag: "denied", val: "unavailable" };
			active++;
			const completion = Promise.resolve()
				.then(() =>
					permitted(id)
						? invoke(id, spec)
						: { tag: "denied" as const, val: "unavailable" as const },
				)
				.then(
					(outcome) => translate(id, spec.everyMs, outcome),
					() => unknown(id),
				)
				.finally(() => {
					active--;
				});
			let timer: ReturnType<typeof setTimeout> | undefined;
			const deadline = new Promise<Wit.ScheduleOutcome>((resolve) => {
				timer = setTimeout(() => resolve(unknown(id)), timeoutMs);
			});
			const result = await Promise.race([completion, deadline]);
			if (timer !== undefined) clearTimeout(timer);
			return result;
		},
		async cron(): Promise<Wit.ScheduleOutcome> {
			return { tag: "denied", val: "unsupported" };
		},
		revoke() {
			revoked = true;
		},
	});
}
/* oxlint-enable anti-slop/no-runtime-typeof */
