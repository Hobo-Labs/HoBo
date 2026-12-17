import {
	type ParsedObservationPage,
	parseObservationPage,
} from "@hobo/mcp/observations";
import {
	type ParsedSourceStatus,
	parseSourceStatus,
} from "./_generated/cue/claude_app/parse.js";
import type { SourceStatus } from "./_generated/cue/claude_app/types.js";

export const MONITOR_SERVER = "host:hobo-monitor";
export const LOCAL_SERVER = "host:hobo";
export const HOSTED_SERVER = "HoBo CI";
export const SERVERS = [LOCAL_SERVER, HOSTED_SERVER] as const;
export const OBSERVATION_SERVERS = [
	MONITOR_SERVER,
	LOCAL_SERVER,
	HOSTED_SERVER,
] as const;
export const LOCAL_SOURCES = [
	"monitoring-health",
	"monitoring-releases",
	"monitoring-incidents",
] as const;

export type ToolResult = Readonly<{
	payload?: unknown;
	cache?: Readonly<{ storedAt: number }>;
}>;

export type WatchEvent =
	| Readonly<{ type: "data"; result: ToolResult }>
	| Readonly<{ type: "error"; error: Readonly<{ code: string }> }>;

export type ObservationWatcher = Readonly<{
	watchTool(
		server: string,
		tool: string,
		input: Readonly<Record<string, never>>,
		handler: (event: WatchEvent) => void,
		options?: Readonly<{ refetchInterval?: number }>,
	): () => void;
}>;

export type SourceUpdate = Readonly<{
	status: ParsedSourceStatus;
	page?: ParsedObservationPage;
}>;

const DENIALS = new Set([
	"needs_reauth",
	"server_not_connected",
	"selection_required",
	"blocked_by_policy",
	"approval_required",
	"not_in_manifest",
	"held_export",
	"not_granted",
	"capability_disabled",
	"capability_removed",
]);

const REFETCH_MS = 60_000;

function parsePage(result: ToolResult): ParsedObservationPage | undefined {
	try {
		return parseObservationPage(result.payload);
	} catch {
		return undefined;
	}
}

export function watchObservation(
	mcp: ObservationWatcher,
	widget: Readonly<{ id: string; source: string }>,
	emit: (update: SourceUpdate) => void,
	servers: readonly string[] = OBSERVATION_SERVERS,
): () => void {
	const base = { widgetId: widget.id, source: widget.source };
	let stop = () => {};
	const attempt = (index: number) => {
		const server = servers[index];
		if (server === undefined) {
			emit({ status: parseSourceStatus({ ...base, state: "unavailable" }) });
			return;
		}
		emit({
			status: parseSourceStatus({ ...base, server, state: "connecting" }),
		});
		stop = mcp.watchTool(
			server,
			widget.source,
			{},
			(event) => {
				if (event.type === "data") {
					const page = parsePage(event.result);
					if (!page) {
						emit({
							status: parseSourceStatus({
								...base,
								server,
								state: "invalid",
								reason: "not an observation page",
							}),
						});
						return;
					}
					const status: SourceStatus = { ...base, server, state: "live" };
					const storedAtMs = event.result.cache?.storedAt;
					if (storedAtMs !== undefined) status.storedAtMs = storedAtMs;
					emit({ status: parseSourceStatus(status), page });
					return;
				}
				const { code } = event.error;
				if (code === "server_not_connected" || code === "not_in_manifest") {
					stop();
					attempt(index + 1);
					return;
				}
				emit({
					status: parseSourceStatus({
						...base,
						server,
						state: DENIALS.has(code) ? "denied" : "stale",
						reason: code.slice(0, 64),
					}),
				});
			},
			{ refetchInterval: REFETCH_MS },
		);
	};
	attempt(0);
	return () => stop();
}
