import { randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import type { CredentialResolver } from "@hobo/cd-core";
import {
	readJaegerSpans,
	readLokiRecords,
	readPrometheusMinute,
	type SignalBackend,
} from "@hobo/cd-source-adapters";
import { type HttpTransport, parseBudgetPolicyDocumentJson } from "@hobo/core";
import {
	createSignalProjections,
	type ObservationProjections,
} from "@hobo/mcp";
import {
	checkCdSignalRegistration,
	type ParsedCdSignalRegistration,
} from "./_generated/cue/hobo/parse.js";
import { createEventFeed, type FrozenWindow } from "./signal-events.js";
import {
	createMetricFeed,
	type MetricReaders,
	metricSources,
} from "./signal-metrics.js";

const MINUTE_MS = 60000;
const WINDOW_MS = 5 * MINUTE_MS;
const SETTLE_MS = 2000;
const POLL_MS = 10000;
const TURNOVER_MS = 2900;
const METRIC_GRACE_MS = 700;
const LOOKBACK_MS = MINUTE_MS;
const EVENT_LIMIT = 500;
const MAX_REGISTRATION_BYTES = 65536;
const TRACE_SOURCES = [
	"monitoring-traces",
	"monitoring-trace-detail",
	"monitoring-dependencies",
] as const;

type ObservationSource = keyof ObservationProjections;
type Refusals = readonly Readonly<{ code: string }>[];
type Snapshot = Readonly<{
	version: string;
	toMs: number;
	open: (subject: string, cwd: string) => ObservationProjections;
}>;
interface Evidence {
	readonly atMs: number;
	metrics?: MetricReaders;
	traces?: FrozenWindow | undefined;
	logs?: FrozenWindow | undefined;
}
export interface SignalMonitor {
	readonly sources: readonly ObservationSource[];
	readonly projections: ObservationProjections;
	version(): Promise<string>;
	isCurrent(version: string): boolean;
	poll(): Promise<void>;
	close(atMs: number): Promise<void>;
	watch(signal: AbortSignal): Promise<void>;
}

export async function readSignalRegistration(
	path: string,
): Promise<ParsedCdSignalRegistration> {
	const { size } = await stat(path);
	const raw =
		size <= MAX_REGISTRATION_BYTES ? await readFile(path, "utf8") : "";
	const checked = checkCdSignalRegistration(
		raw ? parseBudgetPolicyDocumentJson(raw) : undefined,
	);
	if (!checked.ok)
		throw new Error(
			"--signals needs a signal registration; see Service signal onboarding in the CLI README",
		);
	const { service, dependency, deployment } = checked.value;
	if (dependency === service)
		throw new Error("--signals needs a dependency other than the service");
	if (deployment.baseline.revision === deployment.candidate.revision)
		throw new Error("--signals needs two different release revisions");
	return checked.value;
}

function investigatedTrace(
	rows: readonly Readonly<{
		traceId: string;
		severity: string;
		durationMs?: number;
	}>[],
): string | undefined {
	const failed = rows.filter(({ severity }) => severity === "error").at(-1);
	if (failed) return failed.traceId;
	return rows.reduce<(typeof rows)[number] | undefined>(
		(slowest, row) =>
			(row.durationMs ?? 0) > (slowest?.durationMs ?? -1) ? row : slowest,
		undefined,
	)?.traceId;
}

type SignalTarget = Readonly<{
	endpoint: string;
	credential?: string | undefined;
}>;

export async function signalBackend(
	{ endpoint, credential }: SignalTarget,
	{
		http,
		credentials,
	}: Readonly<{ http: HttpTransport; credentials: CredentialResolver }>,
): Promise<SignalBackend> {
	if (credential === undefined) return { http, endpoint };
	const { token } = await credentials
		.resolve(credential, "read")
		.catch(() => ({ token: undefined }));
	return token
		? { http, endpoint, headers: { authorization: `Bearer ${token}` } }
		: { http: unauthorized, endpoint };
}

export function createSignalMonitor(
	registration: ParsedCdSignalRegistration,
	host: Readonly<{
		tenant: string;
		camp: string;
		cwd: string;
		subjects: readonly string[];
		now: () => number;
		http: HttpTransport;
		credentials: CredentialResolver;
		warn: (line: string) => void;
		sleep: (ms: number, signal: AbortSignal) => Promise<void>;
	}>,
): SignalMonitor {
	const { tenant, camp, cwd, subjects, now, http, credentials, warn, sleep } =
		host;
	const { service, dependency, metrics, traces, logs } = registration;
	const identity = {
		tenant,
		project: registration.project,
		service,
		environment: registration.environment,
		deployment: { ...registration.deployment, campId: camp },
	};
	const release = {
		...identity,
		layer: "application",
		metric: "errors",
	} as const;
	const run = randomUUID();
	const refusing = new Map<string, string>();
	const waiting = new Set<AbortController>();
	let current: Snapshot | undefined;
	let published: Evidence | undefined;
	let publications = 0;
	const pause = (ms: number) =>
		sleep(ms, new AbortController().signal).catch(() => {});

	function report(source: string, refused: Refusals) {
		const codes = [...new Set(refused.map(({ code }) => code))].join(", ");
		if ((refusing.get(source) ?? "") === codes) return;
		refusing.set(source, codes);
		warn(
			codes
				? `hobo: ${source} evidence is unavailable: ${codes}`
				: `hobo: ${source} evidence is available again`,
		);
	}

	const connect = (target: SignalTarget) =>
		signalBackend(target, { http, credentials });

	const metricFeed =
		metrics &&
		createMetricFeed(metrics, identity, {
			cwd,
			now,
			connect: () => connect(metrics),
			read: (backend, query, atMs) =>
				readPrometheusMinute(backend, { query, atMs }),
		});
	const traceFeed =
		traces &&
		createEventFeed(release, dependency, {
			now,
			lookbackMs: LOOKBACK_MS,
			read: async (window) => {
				const answer = await readJaegerSpans(await connect(traces), {
					...window,
					service,
					limit: EVENT_LIMIT,
				});
				if (!answer.ok) return answer;
				const { spans, full } = answer.value;
				return {
					ok: true,
					value: {
						events: spans.map((span) => ({
							...span,
							id: `${span.traceId}:${span.spanId}`,
						})),
						full,
					},
				};
			},
		});
	const logFeed =
		logs &&
		createEventFeed(release, dependency, {
			now,
			lookbackMs: LOOKBACK_MS,
			read: async (window) => {
				const answer = await readLokiRecords(await connect(logs), {
					...window,
					query: logs.query,
					limit: EVENT_LIMIT,
				});
				if (!answer.ok) return answer;
				const { records, full } = answer.value;
				return {
					ok: true,
					value: {
						events: records.map(({ recordId, ...record }) => ({
							...record,
							id: recordId,
							service,
						})),
						full,
					},
				};
			},
		});
	const sources: readonly ObservationSource[] = [
		...(metrics ? metricSources(metrics) : []),
		...(traces ? TRACE_SOURCES : []),
		...(logs ? (["monitoring-logs"] as const) : []),
	];
	const firstMs = Math.ceil(now() / MINUTE_MS) * MINUTE_MS;

	async function pollTraces() {
		const traced = await traceFeed?.poll();
		if (traced) report("trace", traced.ok ? [] : traced.reasons);
	}

	async function pollLogs() {
		const logged = await logFeed?.poll();
		if (logged) report("log", logged.ok ? [] : logged.reasons);
	}

	async function poll() {
		await Promise.all([pollTraces(), pollLogs()]);
		if (!published || published.atMs <= firstMs) return;
		const { atMs } = published;
		const traced = traceFeed?.revised() ? traceFeed.close(atMs) : undefined;
		const logged = logFeed?.revised() ? logFeed.close(atMs) : undefined;
		if (!traced && !logged) return;
		publish({
			...published,
			...(traced ? { traces: traced } : undefined),
			...(logged ? { logs: logged } : undefined),
		});
	}

	async function close(atMs: number) {
		const evidence: Evidence = { atMs };
		let complete = false;
		const gathered = Promise.all([
			metricFeed?.collect(atMs).then((collected) => {
				report("metric", collected.refused);
				evidence.metrics = metricFeed.readers(collected, atMs);
			}),
			pollTraces().then(() => {
				evidence.traces = traceFeed?.close(atMs);
			}),
			pollLogs().then(() => {
				evidence.logs = logFeed?.close(atMs);
			}),
		]).then(() => {
			complete = true;
		});
		await Promise.race([gathered, pause(METRIC_GRACE_MS)]);
		if (!complete) {
			publish({ ...evidence });
			await gathered;
		}
		publish(evidence);
	}

	function publish(evidence: Evidence) {
		const { atMs, metrics: readers = {}, ...events } = evidence;
		if (atMs <= firstMs) return;
		published = evidence;
		publications += 1;
		const window = { fromMs: Math.max(firstMs, atMs - WINDOW_MS), toMs: atMs };
		const version = `${run}.${publications}`;
		const traceId = investigatedTrace(events.traces?.rows ?? []);
		current = {
			version,
			toMs: atMs,
			open(subject, workspace) {
				const target = {
					tenant,
					subject,
					cwd: workspace,
					camp,
					grantVersion: version,
					now,
					...window,
				};
				const project = (investigation: {
					search: NonNullable<typeof events.traces>["search"];
					traceId?: string;
				}) => createSignalProjections({ ...target, investigation });
				const traced =
					events.traces &&
					project({
						search: events.traces.search,
						...(traceId === undefined ? undefined : { traceId }),
					});
				const logged = events.logs && project({ search: events.logs.search });
				return {
					...createSignalProjections({ ...target, readers }),
					...Object.fromEntries(
						TRACE_SOURCES.flatMap((source) =>
							traced?.[source] ? [[source, traced[source]]] : [],
						),
					),
					...(logged?.["monitoring-logs"]
						? { "monitoring-logs": logged["monitoring-logs"] }
						: undefined),
				};
			},
		};
		for (const turnover of waiting) turnover.abort();
	}

	const projections: ObservationProjections = Object.fromEntries(
		sources.map((source) => [
			source,
			async (
				request: Parameters<
					NonNullable<ObservationProjections[ObservationSource]>
				>[0],
			) => {
				const project =
					request.tenant === tenant &&
					request.cwd === cwd &&
					subjects.includes(request.subject)
						? current?.open(request.subject, cwd)[source]
						: undefined;
				if (!project) throw new Error("Signal unavailable");
				return project(request);
			},
		]),
	);

	async function version(): Promise<string> {
		if (current && now() - current.toMs > MINUTE_MS) {
			const turnover = new AbortController();
			waiting.add(turnover);
			await sleep(TURNOVER_MS, turnover.signal).catch(() => {});
			waiting.delete(turnover);
		}
		return current?.version ?? run;
	}

	async function watch(signal: AbortSignal) {
		let closed = 0;
		while (!signal.aborted) {
			const atMs = Math.floor((now() - SETTLE_MS) / MINUTE_MS) * MINUTE_MS;
			if (atMs >= firstMs && atMs > closed) {
				closed = atMs;
				await close(atMs);
			} else await poll();
			const nextMs = atMs + MINUTE_MS + SETTLE_MS;
			await sleep(Math.max(0, Math.min(nextMs - now(), POLL_MS)), signal).catch(
				() => {},
			);
		}
	}

	return {
		sources,
		projections,
		version,
		isCurrent: (value: string) => value === (current?.version ?? run),
		poll,
		close,
		watch,
	};
}

const unauthorized: HttpTransport = async () => {
	throw new Error("The backend credential is unavailable");
};
