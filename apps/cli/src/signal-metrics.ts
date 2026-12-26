import type { Outcome } from "@hobo/cd-core";
import {
	createReleaseWatch,
	type ReleaseMonitorOptions,
} from "@hobo/cd-core/telemetry";
import type { SignalBackend } from "@hobo/cd-source-adapters";
import {
	type ObservationProjection,
	releaseComparisonReader,
	type SignalReader,
} from "@hobo/mcp";
import type { CdSignalRegistration } from "./_generated/cue/hobo/types.js";
import { digest, page } from "./local-observations.js";

const MINUTE_MS = 60000;
const COVERAGE = 5;
const COHORTS = ["baseline", "candidate"] as const;
const WATCHER = "signal-monitor";

type Metrics = NonNullable<CdSignalRegistration["metrics"]>;
type Metric = keyof Metrics["signals"];
type Row = Awaited<ReturnType<ObservationProjection>>["rows"][number];
export type ReleaseIdentity = Pick<
	ReleaseMonitorOptions,
	"tenant" | "project" | "service" | "environment"
> &
	Readonly<{ deployment: NonNullable<ReleaseMonitorOptions["deployment"]> }>;
type MinuteReader = (
	backend: SignalBackend,
	query: string,
	atMs: number,
) => Promise<Outcome<number | undefined>>;

const SIGNALS = {
	errors: { layer: "application", metric: "errors" },
	latency: { layer: "application", metric: "latency" },
	saturation: { layer: "application", metric: "saturation" },
	dependency: { layer: "application", metric: "dependency" },
	business: { layer: "application", metric: "business" },
	health: { layer: "infrastructure", metric: "health" },
	network: { layer: "infrastructure", metric: "network" },
	capacity: { layer: "infrastructure", metric: "capacity" },
	routing: { layer: "infrastructure", metric: "routing" },
} as const satisfies Record<
	Metric,
	Pick<ReleaseMonitorOptions, "layer" | "metric">
>;
const FLOORS: readonly string[] = [
	"health",
	"routing",
	"business",
	"dependency",
];
const isMetric = (name: string): name is Metric => Object.hasOwn(SIGNALS, name);
const unitOf = (metric: Metric) =>
	metric === "latency" || metric === "network" ? "s" : "1";

function policies(metrics: Metrics) {
	return Object.entries(metrics.signals).flatMap(([metric, policy]) =>
		isMetric(metric) && policy ? [{ metric, policy }] : [],
	);
}

export function metricSources(metrics: Metrics) {
	const configured = policies(metrics);
	if (configured.length === 0) return [];
	const layers = new Set(configured.map(({ metric }) => SIGNALS[metric].layer));
	return [
		"monitoring-metrics",
		"monitoring-compare",
		"monitoring-alerts",
		...(layers.has("application") ? ["monitoring-application" as const] : []),
		...(layers.has("infrastructure") ? ["monitoring-provider" as const] : []),
		...(configured.some(({ policy }) => policy.objective !== undefined)
			? ["monitoring-slo" as const]
			: []),
	] as const;
}

export type MetricReaders = Readonly<{
	"monitoring-application": SignalReader;
	"monitoring-provider": SignalReader;
	"monitoring-metrics": SignalReader;
	"monitoring-slo": SignalReader;
	"monitoring-alerts": SignalReader;
	"monitoring-compare": SignalReader;
}>;

export function createMetricFeed(
	metrics: Metrics,
	identity: ReleaseIdentity,
	host: Readonly<{
		cwd: string;
		now: () => number;
		connect: () => Promise<SignalBackend>;
		read: MinuteReader;
	}>,
) {
	const { cwd, now, connect, read } = host;
	const { tenant, project, service, environment, deployment } = identity;
	const camp = deployment.campId;
	const scope = digest(tenant, cwd, camp);
	const serviceRef = digest(scope, "service", service);
	const revisionRef = digest(
		scope,
		project,
		service,
		environment,
		deployment.candidate.revision,
	);
	const channels = policies(metrics).map(({ metric, policy }) => ({
		metric,
		policy,
		watch: createReleaseWatch(
			{ ...identity, ...SIGNALS[metric] },
			{
				limit: policy.limit,
				severity: "ticket",
				subject: WATCHER,
				cwd,
				maintenance: () => false,
				notify: async () => {},
			},
		),
	}));
	type Channel = (typeof channels)[number];

	async function observe(
		{ metric, policy, watch }: Channel,
		traffic: Readonly<Record<(typeof COHORTS)[number], number | undefined>>,
		backend: SignalBackend,
		atMs: number,
	) {
		const unit = unitOf(metric);
		const [baseline, candidate] = await Promise.all(
			COHORTS.map(async (cohort) => {
				const sample = await read(backend, policy[cohort], atMs);
				if (!sample.ok || sample.value === undefined) return sample;
				const recorded = await watch[cohort](
					{
						atMs,
						value: sample.value,
						unit,
						traffic: Math.round(traffic[cohort] ?? 0),
						attributes: {},
					},
					{ tenant, now },
				);
				return recorded === "disabled"
					? sample
					: { ok: true as const, value: undefined };
			}),
		);
		return {
			amount: candidate?.ok ? candidate.value : undefined,
			refused: [baseline, candidate].flatMap((sample) =>
				sample && !sample.ok ? sample.reasons : [],
			),
		};
	}

	function good(
		{ metric, policy, watch }: Channel,
		atMs: number,
	): number | undefined {
		const result = watch.compare({ tenant, now: () => atMs });
		if (result.status !== "observed") return undefined;
		return (
			result.pairs.filter(({ candidate }) =>
				FLOORS.includes(metric)
					? candidate >= policy.limit
					: candidate <= policy.limit,
			).length / result.pairs.length
		);
	}

	async function collect(atMs: number) {
		const backend = await connect();
		const [baseline, candidate] = await Promise.all(
			COHORTS.map((cohort) => read(backend, metrics.traffic[cohort], atMs)),
		);
		const traffic = {
			baseline: baseline?.ok ? baseline.value : undefined,
			candidate: candidate?.ok ? candidate.value : undefined,
		};
		const readings = await Promise.all(
			channels.map(async (channel) => {
				const { amount, refused } = await observe(
					channel,
					traffic,
					backend,
					atMs,
				);
				await channel.watch.evaluate({ tenant, now: () => atMs });
				const history = await channel.watch.health({
					tenant,
					subject: WATCHER,
					cwd,
					camp,
					after: atMs / MINUTE_MS + 1 - COVERAGE,
					limit: COVERAGE,
					signal: new AbortController().signal,
				});
				return {
					...channel,
					amount,
					refused,
					history: history.rows,
					comparison: channel.watch.compare({ tenant, now: () => atMs }),
					share: good(channel, atMs),
				};
			}),
		);
		const refused = [baseline, candidate]
			.flatMap((sample) => (sample && !sample.ok ? sample.reasons : []))
			.concat(readings.flatMap((reading) => reading.refused));
		return { readings, refused };
	}

	function readers(
		{ readings }: Awaited<ReturnType<typeof collect>>,
		atMs: number,
	): MetricReaders {
		const summary = (
			source: string,
			reading: (typeof readings)[number],
			state: Row["state"],
			amount: number | undefined,
			unit: "1" | "s",
		): Omit<Row, "seq"> => ({
			observedAtMs: atMs,
			state,
			metric: reading.metric,
			evidence: digest(
				source,
				reading.history.at(-1)?.evidence ?? "",
				String(amount),
			),
			serviceRef,
			revisionRef,
			...(amount === undefined ? undefined : { amount, unit }),
		});
		const serve =
			(rows: readonly Omit<Row, "seq">[]): SignalReader =>
			async ({ after, limit }) => {
				if (rows.length === 0) throw new Error("Signal unavailable");
				return page(
					rows.map((row, index) => ({ ...row, seq: index + 1 })),
					after,
					limit,
				);
			};
		const layer = (
			source: "monitoring-application" | "monitoring-provider",
			name: "application" | "infrastructure",
		) =>
			serve(
				readings
					.filter(({ metric }) => SIGNALS[metric].layer === name)
					.map((reading) =>
						summary(
							source,
							reading,
							reading.history.at(-1)?.state ?? "unknown",
							reading.amount,
							unitOf(reading.metric),
						),
					),
			);
		return {
			"monitoring-application": layer("monitoring-application", "application"),
			"monitoring-provider": layer("monitoring-provider", "infrastructure"),
			"monitoring-metrics": serve(
				readings
					.filter(({ amount }) => amount !== undefined)
					.map((reading) =>
						summary(
							"monitoring-metrics",
							reading,
							"unknown",
							reading.amount,
							unitOf(reading.metric),
						),
					),
			),
			"monitoring-slo": serve(
				readings.flatMap((reading) => {
					const { objective } = reading.policy;
					if (objective === undefined) return [];
					const { share } = reading;
					const state =
						share === undefined
							? "unknown"
							: share >= objective
								? "healthy"
								: "unhealthy";
					return [summary("monitoring-slo", reading, state, share, "1")];
				}),
			),
			"monitoring-alerts": serve(
				readings.flatMap(({ metric, history }) =>
					history.map(({ observedAtMs, evidence, state }) => ({
						observedAtMs,
						evidence,
						state,
						metric,
						serviceRef,
						revisionRef,
					})),
				),
			),
			"monitoring-compare": async (request) => {
				const pages = await Promise.all(
					readings
						.filter(({ comparison }) => comparison.status === "observed")
						.map(({ comparison }) =>
							releaseComparisonReader({
								project,
								service,
								environment,
								compare: () => comparison,
							})({ ...request, after: 0 }),
						),
				);
				return serve(pages.flatMap(({ rows }) => rows))(request);
			},
		};
	}

	return { collect, readers };
}
