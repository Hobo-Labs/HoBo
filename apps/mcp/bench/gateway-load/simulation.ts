import { createHoboCli } from "@hobo/commands";
import type { LoadClock } from "../../../../test/setup/load/clock.js";
import { stageBounds, summarize } from "../../../../test/setup/load/stages.js";
import {
	type AuthContext,
	createHoboMcpServer,
	createObservationBudget,
	MCP_TOOL_CALL_VERB,
	MCP_TOOL_PORT,
	type RateLimitPolicy,
	restrictMonitoring,
	type ToolCallResult,
} from "../../src/index.js";
import {
	backendLatencyMs,
	type Caller,
	callersFor,
	faultWindows,
	type GatewayArrival,
	type GatewayPlan,
	planCalls,
} from "./workload.js";

export const CALL_LIMIT: RateLimitPolicy = {
	capacity: 120,
	refillTokens: 120,
	refillIntervalMs: 60_000,
};
const SOURCE = "monitoring-health";
const SLOW_BACKEND_MS = 4_000;

type Result = "completed" | "throttled" | "timedOut" | "failed";

interface CallRecord {
	readonly arrival: GatewayArrival;
	readonly startedAt: number;
	result?: Result;
	responseMs?: number;
	backendMs?: number;
	handlerMs?: number;
}

function callerKey({ tenant, name }: Caller) {
	return `${tenant}/${name}`;
}

function authFor(caller: Caller): AuthContext {
	const subject = `spiffe://yard/${caller.tenant}/agent/${caller.name}`;
	const auth: AuthContext = {
		subject,
		tenant: caller.tenant,
		principal: { kind: "agent", id: subject },
		scope: [
			{
				port: MCP_TOOL_PORT,
				resource: `tool:${caller.kind === "command" ? "plan" : SOURCE}`,
				verbs: [MCP_TOOL_CALL_VERB],
			},
		],
	};
	if (caller.kind === "command") return auth;
	return restrictMonitoring(auth, {
		profile: "sre",
		cwd: "/yard",
		camp: "prod",
		isCurrent: () => true,
	});
}

function classify(result: ToolCallResult): Result {
	if (result.ok) return "completed";
	if (result.code === "MCP_RATE_LIMITED") return "throttled";
	if (result.code === "MCP_CANCELLED") return "timedOut";
	if (result.code === "MCP_INVALID_PROJECTION") return "failed";
	throw new Error(`unexpected gateway result ${result.code}`);
}

function describe(records: readonly CallRecord[]) {
	const count = (result: Result) =>
		records.filter((record) => record.result === result).length;
	const completed = records.filter(({ result }) => result === "completed");
	return {
		offered: records.length,
		completed: completed.length,
		throttled: count("throttled"),
		timedOut: count("timedOut"),
		failed: count("failed"),
		responseMs: summarize(completed.map(({ responseMs = 0 }) => responseMs)),
		backendMs: summarize(completed.map(({ backendMs = 0 }) => backendMs)),
		platformMs: summarize(
			completed.map(
				({ responseMs = 0, backendMs = 0 }) => responseMs - backendMs,
			),
		),
	};
}

export async function simulateGatewayLoad(plan: GatewayPlan, clock: LoadClock) {
	const arrivals = planCalls(plan);
	const bounds = stageBounds(plan.stages);
	const faults = faultWindows(plan);
	const records: CallRecord[] = [];
	const intakeLag: number[] = [];
	const backendCalls = new Map<number, number>();
	const auths = new Map(
		callersFor(plan).map((caller) => [callerKey(caller), authFor(caller)]),
	);
	const epoch = clock.now();
	let current: CallRecord | undefined;
	let pending = arrivals.length;
	let inFlight = 0;
	let peakInFlight = 0;
	let auditBytes = 0;
	let auditEvents = 0;
	let throttleEvents = 0;
	let peakRssBytes = process.memoryUsage.rss();
	let failure: unknown;

	function within(name: "backendSlow" | "backendDown") {
		const window = faults?.[name];
		const elapsed = clock.now() - epoch;
		return window && elapsed >= window.from && elapsed < window.until;
	}
	async function backend() {
		const record = current;
		if (!record) {
			failure ??= new Error("the backend ran outside a gateway call");
			throw failure;
		}
		const { id } = record.arrival;
		backendCalls.set(id, (backendCalls.get(id) ?? 0) + 1);
		if (within("backendDown")) throw new Error("backend unavailable");
		const latency =
			backendLatencyMs(plan, id) +
			(within("backendSlow") ? SLOW_BACKEND_MS : 0);
		const from = clock.now();
		inFlight++;
		peakInFlight = Math.max(peakInFlight, inFlight);
		await new Promise<void>((resolve) => clock.after(latency, resolve));
		inFlight--;
		record.backendMs = clock.now() - from;
	}
	function audited(event: string, kind: "decision" | "throttle") {
		auditBytes += Buffer.byteLength(event);
		if (kind === "decision") auditEvents++;
		else throttleEvents++;
	}
	const server = createHoboMcpServer({
		cli: {
			...createHoboCli(),
			async run() {
				await backend();
				return {
					exitCode: 0,
					stdout: '{"ok":true,"status":"ok","code":"HOBO_OK"}',
					stderr: "",
				};
			},
		},
		rateLimit: CALL_LIMIT,
		observationBudget: createObservationBudget(),
		projections: {
			async [SOURCE]() {
				await backend();
				return {
					rows: [
						{
							seq: 1,
							evidence: "a".repeat(64),
							observedAtMs: epoch,
							state: "healthy",
						},
					],
					more: false,
				};
			},
		},
		clock: () => clock.now(),
		now: () => new Date(clock.now()).toISOString(),
		auditSink: (event) => audited(JSON.stringify(event), "decision"),
		rateLimitAuditSink: (event) => audited(JSON.stringify(event), "throttle"),
	});

	async function call(arrival: GatewayArrival) {
		const scheduledAt = epoch + arrival.at;
		const record: CallRecord = { arrival, startedAt: clock.now() };
		records.push(record);
		intakeLag.push(record.startedAt - scheduledAt);
		const auth = auths.get(callerKey(arrival.caller));
		if (!auth) throw new Error("the arrival has no caller");
		const started = performance.now();
		current = record;
		const reply =
			arrival.caller.kind === "command"
				? server.callTool("plan", { cwd: "/yard" }, auth)
				: server.callTool(SOURCE, {}, auth);
		record.handlerMs = performance.now() - started;
		current = undefined;
		try {
			record.result = classify(await reply);
		} catch (error) {
			if (!(error instanceof Error) || error.message !== "backend unavailable")
				throw error;
			record.result = "failed";
		}
		record.responseMs = clock.now() - scheduledAt;
	}
	function settle() {
		pending--;
		clock.wake();
	}
	let next = 0;
	function schedule() {
		const elapsed = clock.now() - epoch;
		for (
			let arrival = arrivals[next];
			arrival && arrival.at <= elapsed;
			arrival = arrivals[++next]
		)
			void call(arrival)
				.catch((error) => {
					failure ??= error;
				})
				.finally(settle);
		peakRssBytes = Math.max(peakRssBytes, process.memoryUsage.rss());
		const following = arrivals[next];
		if (following) clock.after(following.at - elapsed, schedule);
	}
	try {
		schedule();
		while (pending > 0) {
			await clock.advance();
			if (failure) throw failure;
		}
	} finally {
		clock.dispose();
	}

	const groups = new Map<string, CallRecord[]>();
	for (const record of records) {
		const key = callerKey(record.arrival.caller);
		const group = groups.get(key) ?? [];
		group.push(record);
		groups.set(key, group);
	}
	const throttled = records.filter(({ result }) => result === "throttled");
	const recoveryMs = (until: number, kind: Caller["kind"]) => {
		const first = records.find(
			({ arrival, result }) =>
				arrival.at >= until &&
				arrival.caller.kind === kind &&
				result === "completed",
		);
		return first ? first.arrival.at + (first.responseMs ?? 0) - until : null;
	};
	return {
		plan,
		limit: CALL_LIMIT,
		outcome: {
			stages: plan.stages.map((stage, index) => {
				const summary = describe(
					records.filter(({ arrival }) => arrival.stage === index),
				);
				return {
					name: stage.name,
					seconds: stage.seconds,
					offeredPerSecond: summary.offered / stage.seconds,
					completedPerSecond: summary.completed / stage.seconds,
					...summary,
				};
			}),
			callers: Object.fromEntries(
				Array.from(groups, ([key, group]) => [key, describe(group)]),
			),
			backendCalls: Array.from(backendCalls.values()).reduce(
				(sum, calls) => sum + calls,
				0,
			),
			throttledAfterBackend: throttled.filter(({ arrival }) =>
				backendCalls.has(arrival.id),
			).length,
			auditEvents,
			throttleEvents,
			auditBytes,
			peakInFlight,
			recoveryMs: Object.fromEntries(
				Object.entries(faults ?? {}).map(([name, { until }]) => [
					name,
					{
						command: recoveryMs(until, "command"),
						observation: recoveryMs(until, "observation"),
					},
				]),
			),
			seconds: (bounds.at(-1)?.until ?? 0) / 1000,
		},
		host: {
			node: process.version,
			peakRssBytes,
			intakeLagMs: summarize(intakeLag),
			throttledHandlerMs: summarize(
				throttled.map(({ handlerMs = 0 }) => handlerMs),
			),
			admittedHandlerMs: summarize(
				records
					.filter(({ result }) => result !== "throttled")
					.map(({ handlerMs = 0 }) => handlerMs),
			),
		},
	};
}
export type GatewayReport = Awaited<ReturnType<typeof simulateGatewayLoad>>;
