import { createHash } from "node:crypto";
import type { createReleaseWatch } from "./watch.js";

type Source = Pick<
	ReturnType<typeof createReleaseWatch>,
	"health" | "binding" | "layer" | "metric"
>;
type Request = Parameters<Source["health"]>[0];
type Health = Awaited<ReturnType<Source["health"]>>["rows"][number];
type Cause =
	| "telemetry-gap"
	| "mixed"
	| "application"
	| "infrastructure"
	| "control";
type Transition = "investigate" | "escalate" | "verify-recovery";

function digest(parts: readonly string[]) {
	return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function classify(
	a: Health | undefined,
	b: Health | undefined,
	c: Health | undefined,
): Cause | undefined {
	if (!a || !b || !c || [a, b, c].some((row) => row.state === "unknown"))
		return "telemetry-gap";
	if ([a, b, c].filter((row) => row.state === "unhealthy").length > 1)
		return "mixed";
	if (a.state === "unhealthy") return "application";
	if (b.state === "unhealthy") return "infrastructure";
	if (c.state === "unhealthy") return "control";
	return undefined;
}

async function history(source: Source, request: Request) {
	const rows = new Map<number, Health>();
	let after = 0;
	for (let page = 0; page < 3; page++) {
		request.signal.throwIfAborted();
		const result = await source.health({ ...request, after, limit: 25 });
		for (const row of result.rows) {
			if (
				row.seq <= after ||
				row.seq !== Math.floor(row.observedAtMs / 60000) + 1 ||
				rows.size >= 60
			)
				throw new RangeError("Invalid monitoring sequence");
			rows.set(row.seq, row);
			after = row.seq;
		}
		if (!result.more) return rows;
	}
	throw new RangeError("Monitoring history exceeds budget");
}

function fold(
	binding: string,
	application: Map<number, Health>,
	infrastructure: Map<number, Health>,
	control: Map<number, Health>,
) {
	const sequences = Array.from(
		new Set([
			...application.keys(),
			...infrastructure.keys(),
			...control.keys(),
		]),
	).sort((a, b) => a - b);
	const releases: Health[] = [];
	const incidents = [];
	let incident: string | undefined;
	let previous: Cause | undefined;
	let previousSeq = 0;
	let clean = 0;
	let openedAt = 0;
	for (const seq of sequences) {
		const a = application.get(seq);
		const b = infrastructure.get(seq);
		const c = control.get(seq);
		const observedAtMs = Math.max(
			a?.observedAtMs ?? 0,
			b?.observedAtMs ?? 0,
			c?.observedAtMs ?? 0,
		);
		const cause =
			previousSeq && seq !== previousSeq + 1
				? "telemetry-gap"
				: classify(a, b, c);
		previousSeq = seq;
		const evidence = digest([
			binding,
			String(seq),
			a?.evidence ?? "",
			b?.evidence ?? "",
			c?.evidence ?? "",
		]);
		const pending = !cause && [a, b, c].some((row) => row?.state === "pending");
		const state = pending
			? "pending"
			: cause === "telemetry-gap"
				? "unknown"
				: cause
					? "unhealthy"
					: "healthy";
		const row: Health = Object.freeze({ seq, observedAtMs, state, evidence });
		releases.push(row);
		if (pending) {
			clean = 0;
			continue;
		}
		let transition: Transition;
		if (cause) {
			clean = 0;
			if (!incident) {
				incident = digest([binding, evidence]);
				openedAt = observedAtMs;
			}
			if (previous === cause) continue;
			transition =
				cause === "mixed" || cause === "telemetry-gap"
					? "escalate"
					: "investigate";
			previous = cause;
		} else {
			if (!incident || ++clean < 5) continue;
			transition = "verify-recovery";
		}
		incidents.push(
			Object.freeze({
				row,
				incident,
				openedAt,
				transition,
				signal: previous,
				sources: Object.freeze({
					application: a?.evidence,
					infrastructure: b?.evidence,
					control: c?.evidence,
				}),
				uncertainty: "correlation-only",
				action:
					transition === "verify-recovery"
						? "propose-regression-check"
						: "inspect",
				key: digest([incident, evidence, transition]),
			}),
		);
		if (!cause) {
			incident = undefined;
			previous = undefined;
		}
	}
	return { releases, incidents };
}

type Incident = ReturnType<typeof fold>["incidents"][number];

function page(rows: Health[], request: Request) {
	const selected = rows.filter((row) => row.seq > request.after);
	return {
		rows: selected.slice(0, request.limit),
		more: selected.length > request.limit,
	};
}

export function createReleaseObserver(
	application: Source,
	infrastructure: Source,
	control: Source,
	enqueueOnce: (event: Incident, signal: AbortSignal) => Promise<void>,
) {
	const { binding } = application;
	if (
		!binding ||
		infrastructure.binding !== binding ||
		control.binding !== binding ||
		application.layer !== "application" ||
		application.metric !== "errors" ||
		infrastructure.layer !== "infrastructure" ||
		infrastructure.metric !== "health" ||
		control.layer !== "control" ||
		control.metric !== "reconciliation"
	)
		throw new RangeError("Incompatible observation sources");
	async function replay(request: Request) {
		if (
			!Number.isSafeInteger(request.after) ||
			request.after < 0 ||
			!Number.isSafeInteger(request.limit) ||
			request.limit < 1 ||
			request.limit > 25
		)
			throw new RangeError("Invalid observation page");
		const [a, b, c] = await Promise.all([
			history(application, request),
			history(infrastructure, request),
			history(control, request),
		]);
		request.signal.throwIfAborted();
		return fold(binding, a, b, c);
	}
	return {
		async incidents(request: Request) {
			return page(
				(await replay(request)).incidents.map((event) => event.row),
				request,
			);
		},
		async releases(request: Request) {
			return page((await replay(request)).releases, request);
		},
		async dispatch(request: Request) {
			const result = await replay(request);
			let after = request.after;
			let delivered = 0;
			for (const event of result.incidents) {
				if (event.row.seq <= after) continue;
				if (delivered >= request.limit) break;
				request.signal.throwIfAborted();
				await enqueueOnce(event, request.signal);
				after = event.row.seq;
				delivered++;
			}
			return { after, delivered };
		},
	};
}
