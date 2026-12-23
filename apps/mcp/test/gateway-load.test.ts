import { beforeAll, expect, it } from "vitest";
import { createVirtualClock } from "../../../test/setup/load/clock.js";
import { loadStages } from "../../../test/setup/load/stages.js";
import {
	CALL_LIMIT,
	type GatewayReport,
	simulateGatewayLoad,
} from "../bench/gateway-load/simulation.js";

let report: GatewayReport;

beforeAll(async () => {
	report = await simulateGatewayLoad(
		{
			seed: 1162,
			peakPerSecond: 8,
			latencyScale: 1,
			faults: true,
			stages: loadStages({ peak: 20, burst: 20, soak: 100, recovery: 20 }),
		},
		createVirtualClock(),
	);
});

function caller(name: string) {
	const summary = report.outcome.callers[name];
	if (!summary) throw new Error(`no calls from ${name}`);
	return summary;
}

function admitted({ offered, throttled }: ReturnType<typeof caller>) {
	return offered - throttled;
}

it("refuses overload before any work reaches the backend", () => {
	const { outcome } = report;
	const callers = Object.values(outcome.callers);
	const offered = callers.reduce((sum, { offered }) => sum + offered, 0);
	const throttled = callers.reduce((sum, { throttled }) => sum + throttled, 0);
	expect(throttled).toBeGreaterThan(0);
	expect(outcome.throttledAfterBackend).toBe(0);
	expect(outcome.backendCalls).toBe(offered - throttled);
});

it("holds a flooding agent to its limit and throttles no other agent in its tenant", () => {
	const windows = Math.ceil(
		(report.outcome.seconds * 1000) / CALL_LIMIT.refillIntervalMs,
	);
	const flood = caller("busy/monorepo");
	expect(flood.throttled).toBeGreaterThan(0);
	expect(admitted(flood)).toBeLessThanOrEqual(
		CALL_LIMIT.capacity + (windows - 1) * CALL_LIMIT.refillTokens,
	);
	for (const name of [
		"busy/developers",
		"steady/developers",
		"quiet/developers",
	])
		expect(caller(name).throttled).toBe(0);
});

it("holds a polling observer to the read budget without throttling another observer", () => {
	const poller = caller("quiet/poller");
	expect(poller.throttled).toBeGreaterThan(0);
	expect(admitted(poller)).toBeLessThanOrEqual(10 + report.outcome.seconds);
	expect(caller("steady/alerts").throttled).toBe(0);
});

it("bounds reads on a slow backend and serves calls again after an outage", () => {
	expect(caller("quiet/poller").timedOut).toBeGreaterThan(0);
	expect(caller("steady/developers").failed).toBeGreaterThan(0);
	for (const fault of ["backendSlow", "backendDown"]) {
		const recovery = report.outcome.recoveryMs[fault];
		expect(recovery?.command).toBeLessThan(5_000);
		expect(recovery?.observation).toBeLessThan(5_000);
	}
	const recovery = report.outcome.stages.at(-1);
	expect(recovery?.failed).toBe(0);
	expect(recovery?.timedOut).toBe(0);
});
