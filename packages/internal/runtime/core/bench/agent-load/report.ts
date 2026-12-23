import type { createSimulatedProvider } from "./provider.js";
import {
	type Arrival,
	type FaultWindow,
	type LoadPlan,
	MICROS_PER_TOKEN,
	stageBounds,
	type TenantName,
} from "./workload.js";

export type Refusal = "queue" | "budget" | "store";
type Operation = "submit" | "claim" | "emptyClaim" | "settle";
type Result = "completed" | "failed" | "expired";

export interface JobRecord {
	readonly arrival: Arrival;
	readonly scheduledAt: number;
	readonly deadline: number;
	claimedAt?: number;
	refused?: Refusal;
	result?: Result;
	closedAt?: number;
	responseMs?: number;
	providerMs?: number;
}

function summarize(values: readonly number[]) {
	const sorted = [...values].sort((a, b) => a - b);
	function rank(fraction: number) {
		const value = sorted[Math.max(0, Math.ceil(fraction * sorted.length) - 1)];
		return value === undefined ? null : Math.round(value * 1000) / 1000;
	}
	return {
		samples: sorted.length,
		p50: rank(0.5),
		p95: rank(0.95),
		p99: rank(0.99),
		max: rank(1),
	};
}

function describe(records: readonly JobRecord[]) {
	const claimed = records.flatMap(({ claimedAt, scheduledAt }) =>
		claimedAt === undefined ? [] : [claimedAt - scheduledAt],
	);
	const completed = records.filter(({ result }) => result === "completed");
	function refused(reason: Refusal) {
		return records.filter((record) => record.refused === reason).length;
	}
	return {
		offered: records.length,
		admitted: records.filter((record) => record.refused === undefined).length,
		refused: {
			queue: refused("queue"),
			budget: refused("budget"),
			store: refused("store"),
		},
		claimed: claimed.length,
		completed: completed.length,
		failed: records.filter(({ result }) => result === "failed").length,
		expired: records.filter(({ result }) => result === "expired").length,
		queueAgeMs: summarize(claimed),
		responseMs: summarize(
			completed.map(({ responseMs }) => responseMs ?? Number.NaN),
		),
		providerMs: summarize(
			completed.map(({ providerMs }) => providerMs ?? Number.NaN),
		),
		platformMs: summarize(
			completed.map(
				({ responseMs, providerMs }) =>
					(responseMs ?? Number.NaN) - (providerMs ?? Number.NaN),
			),
		),
	};
}

export function createLoadLedger(plan: LoadPlan) {
	const records: JobRecord[] = [];
	const operations = {
		submit: [] as number[],
		claim: [] as number[],
		emptyClaim: [] as number[],
		settle: [] as number[],
	} satisfies Record<Operation, number[]>;
	const failures = new Map<string, number>();
	const intakeLag: number[] = [];
	const checkLateness: number[] = [];
	const backlog: { at: number; waiting: number }[] = [];
	const stageEnds: { journalBytes: number; backlog: number }[] = [];
	const counters = {
		attempts: 0,
		refusedAtReservation: 0,
		lostClaims: 0,
		heldSettlements: 0,
		abandonedSettlements: 0,
		deadLetters: 0,
	};
	let excludedMs = 0;
	let peakRssBytes = process.memoryUsage.rss();
	function recoveryMs(from: number, limit: number) {
		const before = backlog.filter(({ at }) => at <= from).at(-1);
		if (!before || before.waiting === 0) return 0;
		const clear = backlog.find(({ at, waiting }) => at > from && waiting === 0);
		return clear && clear.at < limit ? clear.at - from : null;
	}
	return {
		counters,
		offer(
			arrival: Arrival,
			scheduledAt: number,
			now: number,
			deadline: number,
		) {
			const record: JobRecord = { arrival, scheduledAt, deadline };
			records.push(record);
			intakeLag.push(now - scheduledAt);
			return record;
		},
		refuse(record: JobRecord, reason: Refusal) {
			record.refused = reason;
		},
		claim(record: JobRecord, now: number) {
			record.claimedAt ??= now;
		},
		close(record: JobRecord, result: Result, now: number, providerMs: number) {
			record.result = result;
			record.closedAt = now;
			record.responseMs = now - record.scheduledAt;
			record.providerMs = providerMs;
		},
		failure(reason: string) {
			failures.set(reason, (failures.get(reason) ?? 0) + 1);
		},
		async excluded(run: () => Promise<void>) {
			const started = performance.now();
			await run();
			excludedMs += performance.now() - started;
		},
		async timed<T>(
			operation: (result: T | undefined) => Operation,
			run: () => Promise<T>,
		) {
			const started = performance.now() - excludedMs;
			let result: T | undefined;
			try {
				result = await run();
				return result;
			} finally {
				operations[operation(result)].push(
					performance.now() - excludedMs - started,
				);
			}
		},
		check(latenessMs: number) {
			checkLateness.push(latenessMs);
			peakRssBytes = Math.max(peakRssBytes, process.memoryUsage.rss());
		},
		backlog(at: number, waiting: number) {
			const last = backlog.at(-1);
			if (last && (last.waiting === 0) === (waiting === 0)) return;
			backlog.push({ at, waiting });
		},
		ended: (stage: number) => stageEnds[stage] !== undefined,
		endStage(stage: number, journalBytes: number, waiting: number) {
			stageEnds[stage] = { journalBytes, backlog: waiting };
		},
		report(run: {
			provider: ReturnType<typeof createSimulatedProvider>;
			ceilings: Readonly<Record<TenantName, number>>;
			epoch: number;
			unfinished: number;
			faults: Readonly<Record<string, FaultWindow>> | undefined;
			journalBytes: number;
		}) {
			const bounds = stageBounds(plan);
			const { provider } = run;
			const groups = new Map<string, JobRecord[]>();
			for (const record of records) {
				const owner = `${record.arrival.tenant}/${record.arrival.owner}`;
				const group = groups.get(owner) ?? [];
				group.push(record);
				groups.set(owner, group);
			}
			const horizon = (bounds.at(-1)?.until ?? 0) + 1;
			const tokens = Object.values(provider.tokens).reduce((a, b) => a + b, 0);
			return {
				plan,
				outcome: {
					stages: plan.stages.map((stage, index) => {
						const summary = describe(
							records.filter(({ arrival }) => arrival.stage === index),
						);
						const from = run.epoch + (bounds[index]?.from ?? 0);
						const until = run.epoch + (bounds[index]?.until ?? 0);
						const closedInStage = records.filter(
							({ result, closedAt = 0 }) =>
								result === "completed" && closedAt >= from && closedAt < until,
						).length;
						return {
							name: stage.name,
							seconds: stage.seconds,
							offeredPerSecond: summary.offered / stage.seconds,
							completedPerSecond: closedInStage / stage.seconds,
							...summary,
							endBacklog: stageEnds[index]?.backlog ?? null,
						};
					}),
					owners: Object.fromEntries(
						Array.from(groups, ([owner, group]) => [owner, describe(group)]),
					),
					failures: Object.fromEntries(failures),
					timeouts: failures.get("inference timed out") ?? 0,
					providerCalls: provider.totals.calls,
					throttledCalls: provider.totals.throttled,
					refusedAfterInference: records.filter(
						({ arrival, refused }) =>
							refused !== undefined && provider.called(arrival.id),
					).length,
					tokens: { used: provider.tokens, ceilings: run.ceilings },
					spendMicros: tokens * MICROS_PER_TOKEN,
					unfinished: run.unfinished,
					...counters,
					recoveryMs: Object.fromEntries([
						...plan.stages.flatMap((stage, index) =>
							stage.name === "burst"
								? [["burst", recoveryMs(bounds[index]?.until ?? 0, horizon)]]
								: [],
						),
						...Object.entries(run.faults ?? {}).map(([name, { until }]) => [
							name,
							recoveryMs(until, horizon),
						]),
					]),
				},
				host: {
					node: process.version,
					peakRssBytes,
					journalBytes: run.journalBytes,
					journalBytesPerAdmitted:
						run.journalBytes /
						Math.max(
							1,
							records.filter(({ refused }) => refused === undefined).length,
						),
					journalBytesByStage: stageEnds.map((stage) => stage.journalBytes),
					operationMs: {
						submit: summarize(operations.submit),
						claim: summarize(operations.claim),
						emptyClaim: summarize(operations.emptyClaim),
						settle: summarize(operations.settle),
					},
					intakeLagMs: summarize(intakeLag),
					deterministicChecks: {
						expected: Math.floor((bounds.at(-1)?.until ?? 0) / 1000),
						...summarize(checkLateness),
					},
				},
			};
		},
	};
}
export type LoadReport = ReturnType<
	ReturnType<typeof createLoadLedger>["report"]
>;
