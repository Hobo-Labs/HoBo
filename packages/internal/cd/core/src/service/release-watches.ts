import type { PrincipalRef } from "@hobo/core";
import type {
	CampReconciler,
	CdBase,
	CdContext,
	ContinuousDelivery,
	TelemetrySink,
} from "../ports.js";
import {
	createReleaseIncidents,
	type ReleaseIncidentReport,
	type ReleaseWatchOptions,
} from "../telemetry/release-incidents.js";
import { messageOf } from "./errors.js";

export type { ReleaseWatchOptions };

export const RELEASE_WATCH_METRIC = "hobo.cd.release_watch.incident_seconds";
const POLL_MS = 1_000;

type Job = "observe" | "deliver";

export function releaseWatchLoop(
	base: CdBase,
	principal: PrincipalRef,
	options: ReleaseWatchOptions,
	ports: Readonly<{
		cd: Pick<ContinuousDelivery, "desired">;
		reconcilers: readonly CampReconciler[];
		telemetry: TelemetrySink | undefined;
	}>,
	drain: AbortSignal,
	timeoutMs: number,
) {
	const { campId } = options;
	const { store, tenant, now } = base;
	const running = new Map<Job, Promise<void>>();
	const failures = new Map<Job, string>();
	let seen: ReleaseIncidentReport | undefined;
	let timer: ReturnType<typeof setInterval> | undefined;
	const incidents = createReleaseIncidents(
		{
			...options,
			onOutcome(outcome) {
				options.onOutcome?.(outcome);
				ports.telemetry
					?.metrics([
						{
							name: RELEASE_WATCH_METRIC,
							kind: "histogram",
							value: (outcome.endedAtMs - outcome.detectedAtMs) / 1000,
							unit: "s",
							atMs: outcome.endedAtMs,
							attributes: {
								"hobo.camp.id": campId,
								"hobo.release_watch.signal": outcome.signal,
								"hobo.release_watch.result": outcome.result,
							},
						},
					])
					.catch(() => undefined);
			},
		},
		{
			store,
			tenant,
			principal,
			desired: ports.cd.desired,
			lease: () => {
				for (const reconciler of ports.reconcilers) {
					const lease = reconciler.held?.(campId);
					if (lease) return lease;
				}
				return undefined;
			},
		},
	);

	function start(job: Job, work: (ctx: CdContext) => Promise<void>) {
		if (running.has(job) || drain.aborted) return;
		const limit = new AbortController();
		const signal = AbortSignal.any([limit.signal, drain]);
		const expiry = setTimeout(() => {
			failures.set(job, `${job} timed out`);
			limit.abort();
			release();
		}, timeoutMs);
		expiry.unref?.();
		const release = () => {
			if (running.get(job) === run) running.delete(job);
		};
		const run: Promise<void> = work({ tenant, principal, now, signal })
			.then(
				() => {
					if (!signal.aborted) failures.delete(job);
				},
				(error) => {
					if (!signal.aborted) failures.set(job, `${job}: ${messageOf(error)}`);
				},
			)
			.finally(() => {
				clearTimeout(expiry);
				release();
			});
		running.set(job, run);
	}

	function tick() {
		start("observe", async (ctx) => {
			seen = await incidents.observe(ctx);
		});
		start("deliver", async (ctx) => {
			await incidents.deliver(ctx);
		});
	}

	return {
		begin() {
			timer ??= setInterval(tick, POLL_MS);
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
			const failed = [...failures.values()].join("; ");
			const { status = "waiting", detail = "" } = seen ?? {};
			const text = [drain.aborted ? "stopped" : status, detail]
				.filter(Boolean)
				.join(": ");
			return {
				name: `release-watch:${campId}`,
				ok:
					!drain.aborted &&
					failed === "" &&
					status !== "incident" &&
					status !== "recovering",
				detail: failed === "" ? text : `${text} (${failed})`,
			};
		},
	};
}
