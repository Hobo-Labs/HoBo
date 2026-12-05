import {
	CronExpressionUnsupportedError,
	type CronSchedule,
	type FiredTimer,
	type IntervalCronSpec,
	parseIntervalCronSpec,
	parseScheduleId,
	SCHEDULER_PORT,
	type ScheduleId,
	type SchedulerPort,
	type VirtualClock,
} from "@hobo/core";
import {
	isJsonNumber,
	isJsonObject,
	isJsonString,
	type JsonValue,
} from "./json.js";

export type ScheduledJobHandler = (fire: FiredTimer) => void;

export interface LocalScheduler extends SchedulerPort {
	registerJob(
		scheduleId: ScheduleId,
		spec: IntervalCronSpec,
		onFire: ScheduledJobHandler,
	): CronSchedule;
	advance(deltaMs: number): readonly FiredTimer[];
	providerExports(): SchedulerProviderExports;
}

export interface SchedulerProviderExports {
	readonly [port: string]: {
		readonly every: (payload: JsonValue) => CronSchedule;
		readonly cron: (payload: JsonValue) => never;
	};
}

export function createLocalScheduler(clock: VirtualClock): LocalScheduler {
	const jobs = new Map<string, ScheduledJobHandler>();

	const scheduler: LocalScheduler = {
		every(scheduleId: ScheduleId, spec: IntervalCronSpec): CronSchedule {
			return clock.cron(scheduleId, spec);
		},

		registerJob(
			scheduleId: ScheduleId,
			spec: IntervalCronSpec,
			onFire: ScheduledJobHandler,
		): CronSchedule {
			const schedule = clock.cron(scheduleId, spec);
			jobs.set(schedule.scheduleId, onFire);
			return schedule;
		},

		advance(deltaMs: number): readonly FiredTimer[] {
			const fired = clock.advance(deltaMs);
			for (const fire of fired) {
				if (fire.kind !== "cron" || fire.scheduleId === undefined) {
					continue;
				}
				jobs.get(fire.scheduleId)?.(fire);
			}
			return fired;
		},

		providerExports() {
			return {
				[SCHEDULER_PORT]: {
					every: (payload: JsonValue): CronSchedule => {
						if (!isJsonObject(payload)) {
							throw new TypeError("schedule must be an object");
						}
						const record = payload;
						const alias = (
							camel: string,
							snake: string,
						): JsonValue | undefined => {
							const first = record[camel];
							const second = record[snake];
							if (
								first !== undefined &&
								second !== undefined &&
								first !== second
							) {
								throw new TypeError(`${camel} and ${snake} disagree`);
							}
							return first !== undefined ? first : second;
						};
						const everyMs = alias("everyMs", "every_ms");
						const startAtMs = alias("startAtMs", "start_at_ms");
						const jitterMs = alias("jitterMs", "jitter_ms");
						if (!isJsonNumber(everyMs)) {
							throw new TypeError("everyMs must be a number");
						}
						if (startAtMs !== undefined && !isJsonNumber(startAtMs)) {
							throw new TypeError("startAtMs must be a number");
						}
						if (jitterMs !== undefined && jitterMs !== 0) {
							throw new TypeError("scheduler does not support jitter");
						}
						if (!isJsonString(record.scheduleId)) {
							throw new TypeError("scheduleId must be a string");
						}
						const spec = parseIntervalCronSpec({
							every_ms: everyMs,
							...(isJsonNumber(startAtMs)
								? { start_at_ms: startAtMs }
								: undefined),
						});
						return scheduler.every(parseScheduleId(record.scheduleId), spec);
					},
					cron: (payload: JsonValue): never => {
						const expr = isJsonObject(payload) ? payload.expr : undefined;
						throw new CronExpressionUnsupportedError(String(expr ?? ""));
					},
				},
			};
		},
	};

	return Object.freeze(scheduler);
}
