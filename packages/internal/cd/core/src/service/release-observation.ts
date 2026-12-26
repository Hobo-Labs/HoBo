import type { PrincipalRef } from "@hobo/core";
import type { CdBase } from "../ports.js";
import { createReleaseObserver } from "../telemetry/observer.js";

type Reader = Parameters<typeof createReleaseObserver>[0];
export type ReleaseObservation = Readonly<{
	application: Reader;
	infrastructure: Reader;
	control: Reader;
	queueName: string;
	cwd: string;
	camp: string;
	revoked: AbortSignal;
}>;

export function releaseObservationLoop(
	base: CdBase,
	actor: PrincipalRef,
	options: ReleaseObservation,
	drain: AbortSignal,
	timeoutMs: number,
) {
	const {
		application,
		infrastructure,
		control,
		queueName,
		cwd,
		camp,
		revoked,
	} = options;
	if (!queueName.trim() || !camp.trim() || !cwd.trim() || !actor.id.trim())
		throw new RangeError("Incomplete release observation scope");
	const observer = createReleaseObserver(application, infrastructure, control, {
		store: base.store,
		actor,
		queueName,
	});
	const scope = {
		tenant: base.tenant,
		subject: actor.id,
		cwd,
		camp,
		after: 0,
		limit: 25,
	};
	let pending: Promise<void> | undefined;
	let status = "waiting";
	function tick() {
		if (pending || revoked.aborted || drain.aborted) return;
		const controller = new AbortController();
		const signal = AbortSignal.any([controller.signal, drain, revoked]);
		const timer = setTimeout(() => {
			status = "timed out";
			controller.abort();
		}, timeoutMs);
		timer.unref?.();
		if (status === "waiting" || status === "completed") status = "reading";
		pending = observer
			.dispatch({ ...scope, signal })
			.then(
				() => {
					if (!signal.aborted) status = "completed";
				},
				() => {
					if (!signal.aborted) status = "unavailable";
				},
			)
			.finally(() => {
				clearTimeout(timer);
				controller.abort();
				pending = undefined;
			});
	}
	return {
		tick,
		pending: () => pending,
		health() {
			const detail = revoked.aborted
				? "revoked"
				: drain.aborted
					? "stopped"
					: status;
			return {
				name: "release-observation",
				ok: detail === "completed" || detail === "reading",
				detail,
			};
		},
	};
}
