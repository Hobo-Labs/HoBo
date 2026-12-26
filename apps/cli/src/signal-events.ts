import { createHash } from "node:crypto";
import type { Outcome } from "@hobo/cd-core";
import {
	createReleaseInvestigation,
	type ReleaseMonitorOptions,
} from "@hobo/cd-core/telemetry";
import type { SignalSearch } from "@hobo/mcp";

const MINUTE_MS = 60000;
const WINDOW_MS = 5 * MINUTE_MS;
const SEEN_MS = 15 * MINUTE_MS;
const LATE_MS = 30000;

type Investigation = ReturnType<typeof createReleaseInvestigation>;
type Event = Parameters<Investigation["application"]>[0];
export type ServiceEvent = Event & Readonly<{ id: string; service: string }>;
export type EventBatch = Readonly<{
	events: readonly ServiceEvent[];
	full: boolean;
}>;
type EventReader = (
	window: Readonly<{ fromMs: number; toMs: number }>,
) => Promise<Outcome<EventBatch>>;
export type FrozenWindow = Readonly<{
	rows: readonly FrozenRow[];
	search: SignalSearch;
}>;
type FrozenRow = Extract<
	ReturnType<SignalSearch>,
	{ rows: unknown }
>["rows"][number];

const watcher = "signal-monitor";

function freeze(
	investigation: Investigation,
	window: Readonly<{ fromMs: number; toMs: number }>,
	host: Readonly<{ tenant: string; now: () => number }>,
	whole: boolean,
): FrozenWindow {
	const rows: FrozenRow[] = [];
	const evidence = createHash("sha256");
	let complete = whole;
	for (let after = 0, more = true; more; ) {
		const page = investigation.search(
			{ ...window, after },
			{ ...host, subject: watcher },
		);
		if (page.status === "denied" || page.status === "invalid") {
			complete = false;
			break;
		}
		complete &&= !page.truncated;
		evidence.update(page.evidence);
		rows.push(...page.rows);
		after = page.rows.at(-1)?.seq ?? after;
		more = page.more;
	}
	const digest = evidence.digest("hex");
	return {
		rows,
		search: ({ after, traceId }) => {
			const matches = rows.filter(
				(row) =>
					Number(row.seq) > after &&
					(traceId === undefined || row.traceId === traceId),
			);
			const page = matches.slice(0, 16);
			return {
				status: page.length > 0 ? "sampled" : "unknown",
				truncated: !complete,
				more: matches.length > page.length,
				rows: page,
				evidence: digest,
			};
		},
	};
}

export function createEventFeed(
	options: ReleaseMonitorOptions,
	dependency: string,
	host: Readonly<{
		now: () => number;
		lookbackMs: number;
		read: EventReader;
	}>,
) {
	const { now, lookbackMs, read } = host;
	const { tenant, service } = options;
	const firstMs = Math.ceil(now() / MINUTE_MS) * MINUTE_MS;
	const windows = new Map<
		number,
		{ investigation: Investigation; whole: boolean }
	>();
	const seen = new Map<string, number>();
	let coveredMs = now();
	let closedMs = 0;
	let revised = false;

	function deliver(event: ServiceEvent) {
		for (const [fromMs, window] of windows) {
			if (event.endMs < fromMs) continue;
			const record =
				event.service === service
					? window.investigation.application
					: window.investigation.dependency;
			if (record(event, { tenant, now }) !== "accepted") window.whole = false;
		}
	}

	async function poll(): Promise<Outcome<EventBatch>> {
		const toMs = now();
		if (coveredMs < toMs - LATE_MS) {
			for (const window of windows.values()) window.whole = false;
			coveredMs = toMs - LATE_MS;
		}
		const minute = Math.floor(toMs / MINUTE_MS) * MINUTE_MS;
		if (minute >= firstMs && !windows.has(minute))
			windows.set(minute, {
				investigation: createReleaseInvestigation(options, watcher, dependency),
				whole: true,
			});
		const batch = await read({ fromMs: coveredMs - lookbackMs, toMs });
		if (!batch.ok) return batch;
		if (batch.value.full)
			for (const window of windows.values()) window.whole = false;
		for (const event of batch.value.events) {
			if (event.service !== service && event.service !== dependency) continue;
			if (event.endMs > toMs || seen.has(event.id)) continue;
			seen.set(event.id, event.endMs);
			deliver(event);
			if (event.endMs <= closedMs) revised = true;
		}
		for (const [id, endMs] of seen) if (endMs < toMs - SEEN_MS) seen.delete(id);
		coveredMs = toMs;
		return batch;
	}

	function close(atMs: number) {
		revised = false;
		closedMs = atMs;
		const fromMs = Math.max(firstMs, atMs - WINDOW_MS);
		for (const opened of windows.keys())
			if (opened < fromMs) windows.delete(opened);
		const window = windows.get(fromMs);
		return window
			? freeze(
					window.investigation,
					{ fromMs, toMs: atMs },
					{ tenant, now },
					window.whole && coveredMs >= atMs,
				)
			: undefined;
	}

	return { poll, close, revised: () => revised };
}
