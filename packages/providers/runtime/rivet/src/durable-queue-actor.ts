/* oxlint-disable anti-slop/no-runtime-typeof */
import { performance } from "node:perf_hooks";
import { types } from "node:util";
import {
	type DurableQueueLimits,
	type DurableQueueOperation,
	parseDurableQueueLimits,
} from "@hobo/core";
import { createAtomicDurableQueue } from "@hobo/runtime-core/atomic-durable-queue";
import {
	createDurableQueueWitHost,
	type DurableQueueMethod,
	type DurableQueueWitHost,
} from "@hobo/runtime-core/durable-queue-host";
import { createSqliteAtomicQueueStore } from "@hobo/runtime-core/sqlite-atomic-queue-store";
import { actor } from "rivetkit";
import { db, type RawAccess } from "rivetkit/db";

export interface RivetDurableQueueContext {
	readonly name: string;
	readonly key: readonly string[];
	readonly db: RawAccess;
}
export interface RivetDurableQueueOptions {
	readonly actorName: string;
	readonly queueKey: string;
	readonly limits: DurableQueueLimits;
	readonly now: () => number;
	readonly maxInFlight: number;
	readonly timeoutMs: number;
	readonly authorize: (
		claim: Readonly<{
			actorName: string;
			actorKey: readonly string[];
			method: DurableQueueMethod | "limits";
			phase: "dispatch" | "disclose" | "database";
			operation?: DurableQueueOperation;
		}>,
	) => boolean;
}
export interface RivetDurableQueueBinding {
	readonly actor: ReturnType<typeof defineQueueActor>;
	readonly actorName: string;
	readonly limits: DurableQueueLimits;
}

export function createRivetDurableQueueActor(
	options: RivetDurableQueueOptions,
): RivetDurableQueueBinding {
	const limits = parseDurableQueueLimits(options.limits);
	const { actorName, queueKey, now, maxInFlight, timeoutMs, authorize } =
		options;
	if (
		typeof actorName !== "string" ||
		!/^[A-Za-z0-9._:-]{1,128}$/u.test(actorName) ||
		typeof queueKey !== "string" ||
		!/^[A-Za-z0-9._:-]{1,128}$/u.test(queueKey) ||
		!Number.isSafeInteger(maxInFlight) ||
		maxInFlight < 1 ||
		maxInFlight > 1000 ||
		!Number.isSafeInteger(timeoutMs) ||
		timeoutMs < 1 ||
		timeoutMs > 300_000 ||
		typeof now !== "function" ||
		typeof authorize !== "function"
	)
		throw new TypeError("rivet_queue.invalid_options");
	let active = 0;
	function host(context: RivetDurableQueueContext) {
		const deadline = performance.now() + timeoutMs;
		const key = Object.freeze([...context.key]);
		const admitted = active < maxInFlight;
		if (admitted) active++;
		let returned = false;
		let pending = 0;
		let released = false;
		let quarantined = false;
		let claim: Parameters<RivetDurableQueueOptions["authorize"]>[0] | undefined;
		const release = () => {
			if (admitted && returned && pending === 0 && !released && !quarantined) {
				released = true;
				active--;
			}
		};
		const verify = (phase: "dispatch" | "disclose" | "database") => {
			try {
				if (
					!admitted ||
					returned ||
					performance.now() >= deadline ||
					context.name !== actorName ||
					key.length === 0 ||
					key.length > 16 ||
					!key.every((part) => /^[A-Za-z0-9._:-]{1,128}$/u.test(part)) ||
					claim === undefined
				)
					return false;
				const result: unknown = authorize(Object.freeze({ ...claim, phase }));
				if (typeof result === "boolean")
					return result && performance.now() < deadline;
				if (
					types.isPromise(result) &&
					Object.getPrototypeOf(result) === Promise.prototype
				) {
					pending++;
					try {
						void Promise.prototype.then.call(
							result,
							() => {
								pending--;
								release();
							},
							() => {
								pending--;
								release();
							},
						);
					} catch {
						pending--;
						quarantined = true;
					}
				} else quarantined = true;
				return false;
			} catch {
				return false;
			}
		};
		const store = createSqliteAtomicQueueStore({
			queueKey,
			database: {
				async execute(query, ...args) {
					if (!verify("database")) throw new Error("rivet_queue.unavailable");
					pending++;
					try {
						return await context.db.execute(query, ...args);
					} finally {
						pending--;
						release();
					}
				},
			},
		});
		const queue = createAtomicDurableQueue({ store, limits, now });
		const wit = createDurableQueueWitHost(queue, {
			limits,
			now,
			timeoutMs,
			maxInFlight: 1,
			authorize(request) {
				claim = Object.freeze({ actorName, actorKey: key, ...request });
				return verify(request.phase);
			},
		});
		return {
			wit,
			finish() {
				returned = true;
				release();
			},
		};
	}
	async function invoke<K extends keyof DurableQueueWitHost>(
		context: RivetDurableQueueContext,
		method: K,
		...args: Parameters<DurableQueueWitHost[K]>
	): Promise<Awaited<ReturnType<DurableQueueWitHost[K]>>> {
		const { wit, finish } = host(context);
		try {
			const call = wit[method] as (
				...values: Parameters<DurableQueueWitHost[K]>
			) => ReturnType<DurableQueueWitHost[K]>;
			return (await call(...args)) as Awaited<
				ReturnType<DurableQueueWitHost[K]>
			>;
		} finally {
			finish();
		}
	}
	const definition = defineQueueActor(invoke);
	return Object.freeze({ actor: definition, actorName, limits });
}

function defineQueueActor(
	invoke: <K extends keyof DurableQueueWitHost>(
		context: RivetDurableQueueContext,
		method: K,
		...args: Parameters<DurableQueueWitHost[K]>
	) => Promise<Awaited<ReturnType<DurableQueueWitHost[K]>>>,
) {
	return actor({
		db: db({ onMigrate: async () => {} }),
		actions: {
			limits: (context) => invoke(context, "limits"),
			enqueue: (
				context,
				input: Parameters<DurableQueueWitHost["enqueue"]>[0],
			) => invoke(context, "enqueue", input),
			dequeue: (
				context,
				input: Parameters<DurableQueueWitHost["dequeue"]>[0],
			) => invoke(context, "dequeue", input),
			complete: (
				context,
				input: Parameters<DurableQueueWitHost["complete"]>[0],
			) => invoke(context, "complete", input),
			release: (
				context,
				input: Parameters<DurableQueueWitHost["release"]>[0],
			) => invoke(context, "release", input),
			extendLease: (
				context,
				input: Parameters<DurableQueueWitHost["extendLease"]>[0],
			) => invoke(context, "extendLease", input),
		},
	});
}
