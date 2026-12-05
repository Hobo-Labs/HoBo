import {
	parseIntervalCronSpec,
	parseIsoInstant,
	parseScheduleId,
	type ScheduleOutcome,
} from "@hobo/core";
import { type ActorCron, actor, type ScheduledFireInfo } from "rivetkit";
import { db, type RawAccess } from "rivetkit/db";

const schedulerBindings = new WeakMap<object, object>();

export type RivetSchedulerBinding = ReturnType<
	typeof createRivetSchedulerActor
>;

export function isRivetSchedulerBinding(value: RivetSchedulerBinding): boolean {
	try {
		return schedulerBindings.get(value) === value.actor;
	} catch {
		return false;
	}
}

export interface RivetSchedulerContext {
	readonly name: string;
	readonly key: readonly string[];
	readonly db: RawAccess;
	readonly cron: ActorCron;
}
export interface RivetSchedulerOptions {
	readonly actorName: string;
	readonly semanticDigest: string;
	readonly maxSchedules: number;
	readonly maxInFlight: number;
	readonly authorize: (
		claim: Readonly<{
			actorName: string;
			actorKey: readonly string[];
			scheduleId: string;
			phase: "dispatch" | "disclose";
		}>,
	) => boolean;
	readonly verifyFire: (
		context: RivetSchedulerContext,
		scheduleId: string,
		fire: ScheduledFireInfo,
	) => boolean;
	readonly onFire: (
		context: RivetSchedulerContext,
		scheduleId: string,
		fire: ScheduledFireInfo,
	) => void | Promise<void>;
}

export function createRivetSchedulerActor(options: RivetSchedulerOptions) {
	const {
		actorName,
		semanticDigest,
		maxSchedules,
		maxInFlight,
		authorize,
		verifyFire,
		onFire,
	} = options;
	if (
		!/^[A-Za-z0-9._:-]{1,128}$/u.test(actorName) ||
		!/^sha256:[0-9a-f]{64}$/u.test(semanticDigest) ||
		!Number.isSafeInteger(maxSchedules) ||
		maxSchedules < 1 ||
		maxSchedules > 1000 ||
		!Number.isSafeInteger(maxInFlight) ||
		maxInFlight < 1 ||
		maxInFlight > 128
	)
		throw new TypeError("rivet_scheduler.invalid_options");
	let active = 0;
	const permitted = (
		context: RivetSchedulerContext,
		scheduleId: string,
		phase: "dispatch" | "disclose",
	) => {
		try {
			return (
				context.name === actorName &&
				context.key.length > 0 &&
				context.key.length <= 16 &&
				authorize({
					actorName,
					actorKey: [...context.key],
					scheduleId,
					phase,
				}) === true
			);
		} catch {
			return false;
		}
	};
	const unknown = (scheduleId: string): ScheduleOutcome => ({
		tag: "unknown",
		val: parseScheduleId(scheduleId),
	});
	const register = async (
		context: RivetSchedulerContext,
		input: { scheduleId: string; everyMs: number; startAtMs?: number },
	): Promise<ScheduleOutcome> => {
		let id: ReturnType<typeof parseScheduleId>;
		let interval: number;
		try {
			if (!/^[A-Za-z0-9._:-]{1,128}$/u.test(input.scheduleId))
				return { tag: "denied", val: "invalid-argument" };
			id = parseScheduleId(input.scheduleId);
			interval = parseIntervalCronSpec({
				every_ms: input.everyMs,
				...(input.startAtMs !== undefined
					? { start_at_ms: input.startAtMs }
					: undefined),
			}).everyMs;
		} catch {
			return { tag: "denied", val: "invalid-argument" };
		}
		if (input.startAtMs !== undefined || interval < 5000)
			return { tag: "denied", val: "unsupported" };
		if (!permitted(context, id, "dispatch"))
			return { tag: "denied", val: "unavailable" };
		if (active >= maxInFlight) return { tag: "denied", val: "unavailable" };
		active++;
		try {
			const reservation = await context.db.transaction(async (tx) => {
				const rows = await tx.execute<{ interval: number; digest: string }>(
					"SELECT interval, digest FROM hobo_scheduler WHERE id=?",
					id,
				);
				if (rows.length > 1) throw new Error("invalid reservation");
				if (rows.length === 1) {
					const prior = rows[0];
					if (
						!prior ||
						!Number.isSafeInteger(prior.interval) ||
						prior.digest !== semanticDigest
					)
						throw new Error("invalid reservation");
					return prior.interval === interval ? "existing" : "conflict";
				}
				const count = await tx.execute<{ count: number }>(
					"SELECT count(*) AS count FROM hobo_scheduler",
				);
				if (
					count.length !== 1 ||
					!Number.isSafeInteger(count[0]?.count) ||
					(count[0]?.count ?? -1) < 0
				)
					throw new Error("invalid count");
				if ((count[0]?.count ?? maxSchedules) >= maxSchedules)
					return "capacity";
				await tx.execute(
					"INSERT INTO hobo_scheduler(id, interval, digest) VALUES(?,?,?)",
					id,
					interval,
					semanticDigest,
				);
				return "created";
			});
			if (reservation === "conflict") return { tag: "denied", val: "conflict" };
			if (reservation === "capacity")
				return { tag: "denied", val: "unavailable" };
			if (!permitted(context, id, "dispatch")) return unknown(id);
			const name = `hobo:${id}`;
			let job = await context.cron.get(name);
			if (!job && reservation === "created") {
				await context.cron.every({
					name,
					interval,
					action: "fire",
					args: [id, semanticDigest],
					maxHistory: 0,
				});
				job = await context.cron.get(name);
			}
			if (
				job?.kind !== "every" ||
				job.interval !== interval ||
				job.action !== "fire" ||
				job.name !== name ||
				job.args.length !== 2 ||
				job.args[0] !== id ||
				job.args[1] !== semanticDigest ||
				!Number.isSafeInteger(job.nextRunAt) ||
				job.nextRunAt < 0 ||
				!permitted(context, id, "disclose")
			)
				return unknown(id);
			return {
				tag: "ok",
				val: {
					scheduleId: id,
					everyMs: interval,
					nextFireAt: parseIsoInstant(new Date(job.nextRunAt).toISOString()),
					deduped: reservation === "existing",
				},
			};
		} catch {
			return unknown(id);
		} finally {
			active--;
		}
	};
	const definition = actor({
		db: db({
			onMigrate: async (database) => {
				await database.execute(
					"CREATE TABLE IF NOT EXISTS hobo_scheduler(id TEXT PRIMARY KEY, interval INTEGER NOT NULL, digest TEXT NOT NULL)",
				);
			},
		}),
		actions: {
			every: (
				context,
				input: { scheduleId: string; everyMs: number; startAtMs?: number },
			) => register(context, input),
			fire: async (
				context,
				scheduleId: string,
				digest: string,
				fire: ScheduledFireInfo,
			) => {
				if (
					digest !== semanticDigest ||
					!/^[A-Za-z0-9._:-]{1,128}$/u.test(scheduleId) ||
					!fire ||
					fire.kind !== "every" ||
					fire.name !== `hobo:${scheduleId}` ||
					!verifyFire(context, scheduleId, fire)
				)
					throw new Error("rivet_scheduler.fire_unverified");
				await onFire(context, scheduleId, fire);
			},
		},
	});
	const database: object = Object.getOwnPropertyDescriptor(
		definition.config,
		"db",
	)?.value;
	Object.freeze(database);
	Object.freeze(definition.config.actions);
	Object.freeze(definition.config.options);
	Object.freeze(definition.config);
	Object.freeze(definition);
	const binding = Object.freeze({
		actor: definition,
		actorName,
		semanticDigest,
		maxSchedules,
		maxInFlight,
	});
	schedulerBindings.set(binding, definition);
	return binding;
}
