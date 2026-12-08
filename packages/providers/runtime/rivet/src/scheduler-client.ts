import {
	type CronExpressionOutcome,
	type CronExpressionSpec,
	type IntervalCronSpec,
	parseCronExpressionSpec,
	parseIntervalCronSpec,
	parseIsoInstant,
	parseScheduleId,
	type ScheduleId,
	type ScheduleOutcome,
	type SchedulerPort,
} from "@hobo/core";
import {
	isRivetSchedulerBinding,
	type RivetSchedulerBinding,
} from "./scheduler-actor.js";
import { synchronousResult } from "./synchronous-result.js";

export interface RivetSchedulerTransport {
	readonly every: (
		input: Readonly<{
			scheduleId: string;
			everyMs: number;
			startAtMs?: number;
		}>,
	) => Promise<ScheduleOutcome>;
	readonly cron: (
		input: Readonly<{ scheduleId: string; expression: string }>,
	) => Promise<CronExpressionOutcome>;
}
export interface RivetSchedulerClientOptions {
	readonly binding: RivetSchedulerBinding;
	readonly transport: RivetSchedulerTransport;
	readonly maxInFlight: number;
	readonly timeoutMs: number;
	readonly verify: (
		claim: Readonly<{
			binding: RivetSchedulerBinding;
			transport: RivetSchedulerTransport;
			scheduleId: ScheduleId;
			phase: "dispatch" | "disclose";
		}>,
	) => boolean;
}
export function createRivetSchedulerClient(
	options: RivetSchedulerClientOptions,
): SchedulerPort {
	const { binding, transport, maxInFlight, timeoutMs, verify } = options;
	const send = transport.every;
	const invoke = send.bind(transport);
	const sendCron = transport.cron;
	const invokeCron = sendCron.bind(transport);
	if (
		!isRivetSchedulerBinding(binding) ||
		!Number.isSafeInteger(maxInFlight) ||
		maxInFlight < 1 ||
		maxInFlight > 128 ||
		!Number.isSafeInteger(timeoutMs) ||
		timeoutMs < 1 ||
		timeoutMs > 60_000
	)
		throw new TypeError("rivet_scheduler.invalid_client_options");
	let active = 0;
	const allowed = (scheduleId: ScheduleId, phase: "dispatch" | "disclose") => {
		try {
			return (
				isRivetSchedulerBinding(binding) &&
				transport.every === send &&
				transport.cron === sendCron &&
				synchronousResult(verify({ binding, transport, scheduleId, phase })) ===
					true
			);
		} catch {
			return false;
		}
	};
	const unknown = (
		scheduleId: ScheduleId,
	): Extract<ScheduleOutcome, { tag: "unknown" }> => ({
		tag: "unknown",
		val: scheduleId,
	});
	const translate = (
		id: ScheduleId,
		everyMs: number,
		result: ScheduleOutcome,
	): ScheduleOutcome => {
		try {
			if (!allowed(id, "disclose")) return unknown(id);
			if (result.tag === "denied") {
				if (
					[
						"invalid-argument",
						"conflict",
						"unsupported",
						"unavailable",
					].includes(result.val)
				)
					return { tag: "denied", val: result.val };
				return unknown(id);
			}
			if (
				result.tag !== "ok" ||
				result.val.scheduleId !== id ||
				result.val.everyMs !== everyMs ||
				(result.val.deduped !== true && result.val.deduped !== false)
			)
				return unknown(id);
			return {
				tag: "ok",
				val: {
					scheduleId: id,
					everyMs,
					nextFireAt: parseIsoInstant(result.val.nextFireAt),
					deduped: result.val.deduped,
				},
			};
		} catch {
			return unknown(id);
		}
	};
	const translateCron = (
		id: ScheduleId,
		expression: string,
		result: CronExpressionOutcome,
	): CronExpressionOutcome => {
		try {
			if (!allowed(id, "disclose")) return unknown(id);
			if (result.tag === "denied") {
				if (
					[
						"invalid-argument",
						"conflict",
						"unsupported",
						"unavailable",
					].includes(result.val)
				)
					return { tag: "denied", val: result.val };
				return unknown(id);
			}
			if (
				result.tag !== "ok" ||
				result.val.scheduleId !== id ||
				result.val.expression !== expression ||
				(result.val.deduped !== true && result.val.deduped !== false)
			)
				return unknown(id);
			return {
				tag: "ok",
				val: {
					scheduleId: id,
					expression,
					nextFireAt: parseIsoInstant(result.val.nextFireAt),
					deduped: result.val.deduped,
				},
			};
		} catch {
			return unknown(id);
		}
	};
	return Object.freeze({
		async cron(
			id: ScheduleId,
			spec: CronExpressionSpec,
		): Promise<CronExpressionOutcome> {
			let captured: CronExpressionSpec;
			try {
				if (!/^[A-Za-z0-9._:-]{1,128}$/u.test(id))
					return { tag: "denied", val: "invalid-argument" };
				parseScheduleId(id);
				captured = parseCronExpressionSpec(spec.expression);
			} catch {
				return { tag: "denied", val: "invalid-argument" };
			}
			if (active >= maxInFlight || !allowed(id, "dispatch"))
				return { tag: "denied", val: "unavailable" };
			active++;
			const completion = Promise.resolve()
				.then(() =>
					allowed(id, "dispatch")
						? invokeCron({ scheduleId: id, expression: captured.expression })
						: { tag: "denied" as const, val: "unavailable" as const },
				)
				.then(
					(result) => translateCron(id, captured.expression, result),
					() => unknown(id),
				)
				.finally(() => {
					active--;
				});
			let timer: ReturnType<typeof setTimeout> | undefined;
			const deadline = new Promise<CronExpressionOutcome>((resolve) => {
				timer = setTimeout(() => resolve(unknown(id)), timeoutMs);
			});
			const result = await Promise.race([completion, deadline]);
			if (timer !== undefined) clearTimeout(timer);
			return result;
		},
		async every(
			id: ScheduleId,
			spec: IntervalCronSpec,
		): Promise<ScheduleOutcome> {
			let captured: ReturnType<typeof parseIntervalCronSpec>;
			try {
				if (!/^[A-Za-z0-9._:-]{1,128}$/u.test(id))
					return { tag: "denied", val: "invalid-argument" };
				parseScheduleId(id);
				captured = parseIntervalCronSpec({
					every_ms: spec.everyMs,
					...(spec.startAtMs !== undefined
						? { start_at_ms: spec.startAtMs }
						: undefined),
				});
			} catch {
				return { tag: "denied", val: "invalid-argument" };
			}
			if (captured.startAtMs !== undefined || captured.everyMs < 5000)
				return { tag: "denied", val: "unsupported" };
			if (active >= maxInFlight || !allowed(id, "dispatch"))
				return { tag: "denied", val: "unavailable" };
			active++;
			const completion = Promise.resolve()
				.then(() =>
					allowed(id, "dispatch")
						? invoke({ scheduleId: id, everyMs: captured.everyMs })
						: { tag: "denied" as const, val: "unavailable" as const },
				)
				.then(
					(result) => translate(id, captured.everyMs, result),
					() => unknown(id),
				)
				.finally(() => {
					active--;
				});
			let timer: ReturnType<typeof setTimeout> | undefined;
			const deadline = new Promise<ScheduleOutcome>((resolve) => {
				timer = setTimeout(() => resolve(unknown(id)), timeoutMs);
			});
			const result = await Promise.race([completion, deadline]);
			if (timer !== undefined) clearTimeout(timer);
			return result;
		},
	});
}
