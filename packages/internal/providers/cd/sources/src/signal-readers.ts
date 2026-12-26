import { createHash } from "node:crypto";
import type { JsonValue } from "@bufbuild/protobuf";
import type { Outcome } from "@hobo/cd-core";
import {
	invalid,
	isJsonNumber,
	isJsonString,
	parseJsonText,
	refuse,
	sampleValue,
} from "@hobo/cd-core/verification/adapter";
import type { HttpTransport } from "@hobo/core";
import {
	checkJaegerNoTraces,
	checkJaegerTraces,
	checkLokiStreams,
	checkPrometheusVector,
	checkSpanId,
	checkTraceId,
} from "./_generated/cue/signals/parse.js";

export type SignalBackend = Readonly<{
	http: HttpTransport;
	endpoint: string;
	headers?: Readonly<Record<string, string>>;
}>;
type Window = Readonly<{ fromMs: number; toMs: number; limit: number }>;
export type TraceSpan = Readonly<{
	service: string;
	traceId: string;
	spanId: string;
	parentSpanId?: string;
	startMs: number;
	endMs: number;
	status: "ok" | "error";
}>;
export type LogRecord = Readonly<{
	recordId: string;
	traceId: string;
	spanId: string;
	endMs: number;
	severity: "info" | "warn" | "error";
}>;

const TIMEOUT_MS = 5000;
const MAX_RESPONSE_BYTES = 1048576;
const LOOPBACK = new Set(["127.0.0.1", "[::1]", "localhost"]);
const OTLP_ERROR = 2;

function backendUrl(endpoint: string, path: string): URL | undefined {
	if (!URL.canParse(endpoint)) return undefined;
	const base = new URL(endpoint);
	const secure =
		base.protocol === "https:" ||
		(base.protocol === "http:" && LOOPBACK.has(base.hostname));
	if (!secure || base.username || base.password || base.search || base.hash)
		return undefined;
	base.pathname = `${base.pathname.replace(/\/$/, "")}${path}`;
	return base;
}

async function get(
	backend: SignalBackend,
	source: string,
	path: string,
	parameters: Readonly<Record<string, string>>,
): Promise<Outcome<Readonly<{ status: number; body: JsonValue }>>> {
	const url = backendUrl(backend.endpoint, path);
	if (!url)
		return refuse(
			"health-source-endpoint-invalid",
			`The ${source} endpoint must be https, or http on loopback, without userinfo or a query`,
			source,
		);
	for (const [name, value] of Object.entries(parameters))
		url.searchParams.set(name, value);
	let response: Awaited<ReturnType<HttpTransport>>;
	try {
		response = await backend.http({
			method: "GET",
			url: url.toString(),
			headers: { accept: "application/json", ...backend.headers },
			timeoutMs: TIMEOUT_MS,
			maxResponseBytes: MAX_RESPONSE_BYTES,
		});
	} catch {
		return refuse(
			"health-source-transport-failed",
			`The ${source} request did not complete`,
			source,
		);
	}
	const body = parseJsonText(response.body);
	if (response.status !== 200 && response.status !== 404)
		return refuse(
			"health-source-http-error",
			`${source} answered ${response.status}`,
			source,
		);
	return body === undefined
		? invalid(source, `${source} answered with a body that is not JSON`)
		: { ok: true, value: { status: response.status, body } };
}

const milliseconds = (nanoseconds: string) =>
	Number(BigInt(nanoseconds) / 1000000n);

export async function readPrometheusMinute(
	backend: SignalBackend,
	request: Readonly<{ query: string; atMs: number }>,
): Promise<Outcome<number | undefined>> {
	const answer = await get(backend, "prometheus", "/api/v1/query", {
		query: request.query,
		time: String(request.atMs / 1000),
	});
	if (!answer.ok) return answer;
	const parsed = checkPrometheusVector(answer.value.body);
	if (answer.value.status !== 200 || !parsed.ok)
		return invalid("prometheus", "Prometheus did not answer with a vector");
	const { data, warnings = [] } = parsed.value;
	if (warnings.length > 0)
		return invalid("prometheus", "Prometheus answered with partial data");
	if (data.result.length > 1)
		return invalid("prometheus", "The query selects more than one series");
	const [seconds, text] = data.result[0]?.value ?? [];
	if (text === undefined) return { ok: true, value: undefined };
	if (!isJsonNumber(seconds) || Math.round(seconds * 1000) !== request.atMs)
		return invalid("prometheus", "The sample is not from the asked minute");
	return {
		ok: true,
		value: isJsonString(text) ? sampleValue(text) : undefined,
	};
}

export async function readJaegerSpans(
	backend: SignalBackend,
	request: Window & Readonly<{ service: string }>,
): Promise<Outcome<Readonly<{ spans: readonly TraceSpan[]; full: boolean }>>> {
	const answer = await get(backend, "jaeger", "/api/v3/traces", {
		"query.serviceName": request.service,
		"query.startTimeMin": new Date(request.fromMs).toISOString(),
		"query.startTimeMax": new Date(request.toMs).toISOString(),
		"query.searchDepth": String(request.limit),
	});
	if (!answer.ok) return answer;
	const { status, body } = answer.value;
	if (status === 404)
		return checkJaegerNoTraces(body).ok
			? { ok: true, value: { spans: [], full: false } }
			: invalid("jaeger", "Jaeger does not serve its v3 trace search");
	const parsed = checkJaegerTraces(body);
	if (!parsed.ok)
		return invalid("jaeger", "Jaeger did not answer with OTLP traces");
	const spans: TraceSpan[] = [];
	for (const resource of parsed.value.result.resourceSpans ?? []) {
		const service = resource.resource.attributes.find(
			({ key }) => key === "service.name",
		)?.value.stringValue;
		if (!service) return invalid("jaeger", "A span names no service");
		for (const span of resource.scopeSpans.flatMap((scope) => scope.spans))
			spans.push({
				service,
				traceId: span.traceId,
				spanId: span.spanId,
				...(span.parentSpanId
					? { parentSpanId: span.parentSpanId }
					: undefined),
				startMs: milliseconds(span.startTimeUnixNano),
				endMs: milliseconds(span.endTimeUnixNano),
				status: span.status?.code === OTLP_ERROR ? "error" : "ok",
			});
	}
	const traces = new Set(spans.map(({ traceId }) => traceId));
	return { ok: true, value: { spans, full: traces.size >= request.limit } };
}

const FAILED =
	/^(?:err|error|fatal|crit|critical|alert|emerg|emergency|panic)$/;
const WARNED = /^warn(?:ing)?$/;

function severityOf(
	labels: Readonly<Record<string, string | undefined>>,
): LogRecord["severity"] {
	const number = Number(labels.severity_number ?? 0);
	const levels = [labels.severity_text, labels.detected_level].map((level) =>
		(level ?? "").toLowerCase().replace(/[0-9]+$/, ""),
	);
	if (number >= 17 || levels.some((level) => FAILED.test(level)))
		return "error";
	return number >= 13 || levels.some((level) => WARNED.test(level))
		? "warn"
		: "info";
}

export async function readLokiRecords(
	backend: SignalBackend,
	request: Window & Readonly<{ query: string }>,
): Promise<
	Outcome<
		Readonly<{
			records: readonly LogRecord[];
			untraced: number;
			full: boolean;
		}>
	>
> {
	const answer = await get(backend, "loki", "/loki/api/v1/query_range", {
		query: request.query,
		start: `${request.fromMs}000000`,
		end: `${request.toMs}000000`,
		limit: String(request.limit),
		direction: "forward",
	});
	if (!answer.ok) return answer;
	const parsed = checkLokiStreams(answer.value.body);
	if (answer.value.status !== 200 || !parsed.ok)
		return invalid("loki", "Loki did not answer with log streams");
	if (parsed.value.warnings?.length)
		return invalid("loki", "Loki answered with partial data");
	const records: LogRecord[] = [];
	let untraced = 0;
	for (const { stream, values } of parsed.value.data.result) {
		const trace = checkTraceId(stream.trace_id);
		const span = checkSpanId(stream.span_id);
		for (const [at, line] of values) {
			if (!trace.ok || !span.ok || !isJsonString(at)) {
				untraced += 1;
				continue;
			}
			records.push({
				recordId: createHash("sha256")
					.update(JSON.stringify([at, line, trace.value, span.value]))
					.digest("hex"),
				traceId: trace.value,
				spanId: span.value,
				endMs: milliseconds(at),
				severity: severityOf(stream),
			});
		}
	}
	records.sort((a, b) => a.endMs - b.endMs);
	return {
		ok: true,
		value: {
			records,
			untraced,
			full: records.length + untraced >= request.limit,
		},
	};
}
