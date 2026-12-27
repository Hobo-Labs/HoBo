import type { PrincipalRef } from "@hobo/core";
import type {
	CampReconciler,
	CdBase,
	CdContext,
	ContinuousDelivery,
	TelemetrySink,
} from "../ports.js";
import {
	type CanaryTrialOptions,
	type CanaryTrialStatus,
	createCanaryTrial,
} from "../rollout/canary-trial.js";
import { CANARY_TRIAL_SETTLE_MS } from "../rollout/orchestrator.js";
import { messageOf } from "./errors.js";

const FAILING: ReadonlySet<string> = new Set([
	"escalated",
	"halted",
	"unavailable",
	"timed out",
]);

export const CANARY_TRIAL_METRIC = "hobo.cd.canary_trial.transitions";
const GUARD_MS = 1_000;
const GUARD_TIMEOUT_MS = 10_000;

type Job = "seek" | "confirm" | "guard";

export function canaryTrialLoop(
	base: CdBase,
	principal: PrincipalRef,
	options: CanaryTrialOptions,
	ports: Readonly<{
		cd: Pick<ContinuousDelivery, "rollouts" | "desired">;
		reconcilers: readonly CampReconciler[];
		telemetry: TelemetrySink | undefined;
	}>,
	drain: AbortSignal,
	timeoutMs: number,
) {
	const { campId } = options;
	const { store, tenant, now } = base;
	const running = new Map<Job, Promise<void>>();
	let status: CanaryTrialStatus | "waiting" | "unavailable" | "timed out" =
		"waiting";
	let detail = "";
	let timer: ReturnType<typeof setInterval> | undefined;
	const trial = createCanaryTrial(options, {
		store,
		tenant,
		trials: ports.cd.rollouts.trials,
		desired: ports.cd.desired,
		lease: () => {
			for (const reconciler of ports.reconcilers) {
				const lease = reconciler.held?.(campId);
				if (lease) return lease;
			}
			return undefined;
		},
		onRecord(record) {
			ports.telemetry
				?.metrics([
					{
						name: CANARY_TRIAL_METRIC,
						kind: "counter",
						value: 1,
						unit: "{transition}",
						atMs: record.atMs,
						attributes: {
							"hobo.camp.id": campId,
							"hobo.rollout.id": record.rolloutId,
							"hobo.canary_trial.state": record.state,
						},
					},
				])
				.catch(() => undefined);
		},
	});

	function start(
		job: Job,
		work: (ctx: CdContext) => Promise<CanaryTrialStatus | undefined>,
		done: (next: CanaryTrialStatus | undefined) => void,
	) {
		if (running.has(job) || drain.aborted) return;
		const limit = new AbortController();
		const signal = AbortSignal.any([limit.signal, drain]);
		const expiry = setTimeout(
			() => {
				status = "timed out";
				detail = job;
				limit.abort();
				release();
			},
			job === "guard"
				? Math.min(
						timeoutMs,
						GUARD_TIMEOUT_MS +
							(status === "restoring" ? CANARY_TRIAL_SETTLE_MS : 0),
					)
				: timeoutMs,
		);
		expiry.unref?.();
		const release = () => {
			if (running.get(job) === run) running.delete(job);
		};
		const run: Promise<void> = work({ tenant, principal, now, signal })
			.then(
				(next) => {
					if (!signal.aborted) done(next);
				},
				(error) => {
					if (signal.aborted) return;
					status = "unavailable";
					detail = `${job}: ${messageOf(error)}`;
				},
			)
			.finally(() => {
				clearTimeout(expiry);
				release();
			});
		running.set(job, run);
	}

	function tick() {
		start("guard", trial.guard, (open) => {
			if (open && open !== "halted") {
				status = open;
				detail = "";
				start(
					"confirm",
					async (ctx) => {
						await trial.confirm(ctx);
						return undefined;
					},
					() => undefined,
				);
				return;
			}
			start("seek", trial.seek, (next) => {
				status =
					open && (next === "idle" || next === "spent")
						? open
						: (next ?? "idle");
				detail = "";
			});
		});
	}

	return {
		begin() {
			timer ??= setInterval(tick, GUARD_MS);
			timer.unref?.();
			tick();
		},
		stop() {
			clearInterval(timer);
		},
		pending: () =>
			running.size === 0
				? undefined
				: Promise.all(running.values()).then(() => undefined),
		health() {
			const text = drain.aborted ? "stopped" : status;
			return {
				name: `canary-trial:${campId}`,
				ok: !FAILING.has(text),
				detail: detail === "" ? text : `${text} (${detail})`,
			};
		},
	};
}
