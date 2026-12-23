import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, expect, it } from "vitest";
import { createVirtualClock } from "../../bench/agent-load/clock.js";
import type { LoadReport } from "../../bench/agent-load/report.js";
import { simulateAgentLoad } from "../../bench/agent-load/simulation.js";
import type { LoadPlan } from "../../bench/agent-load/workload.js";

const plan: LoadPlan = {
	seed: 1162,
	peakPerSecond: 8,
	slots: 8,
	latencyScale: 1,
	faults: true,
	stages: [
		{ name: "peak", seconds: 10, factor: 1 },
		{ name: "burst", seconds: 10, factor: 2 },
		{ name: "soak", seconds: 60, factor: 1 },
		{ name: "recovery", seconds: 10, factor: 0.5 },
	],
};
let report: LoadReport;

beforeAll(async () => {
	const directory = mkdtempSync(join(tmpdir(), "hobo-agent-load-"));
	try {
		report = await simulateAgentLoad(
			plan,
			createVirtualClock(),
			join(directory, "journal.sqlite"),
		);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

function owner(name: string) {
	const summary = report.outcome.owners[name];
	if (!summary) throw new Error(`no load from ${name}`);
	return summary;
}

it("starves no owner while a noisy tenant exceeds its queue share", () => {
	expect(report.outcome.unfinished).toBe(0);
	for (const summary of Object.values(report.outcome.owners))
		expect(summary.claimed).toBe(summary.admitted);
	const lost = Object.values(report.outcome.owners).reduce(
		(sum, { failed, expired }) => sum + failed + expired,
		0,
	);
	expect(report.outcome.deadLetters).toBe(lost);
	expect(owner("busy/monorepo").refused.queue).toBeGreaterThan(0);
	expect(owner("busy/developers").refused.queue).toBe(0);
	expect(owner("quiet/developers").refused.queue).toBe(0);
	expect(owner("steady/alerts").refused.queue).toBe(0);
	expect(owner("quiet/developers").queueAgeMs.max).toBeLessThan(2_000);
	for (const name of ["busy/developers", "steady/alerts"])
		expect(owner(name).queueAgeMs.p95).toBeLessThan(
			owner("busy/monorepo").queueAgeMs.p95 ?? 0,
		);
});

it("holds every tenant under its token ceiling and confines exhaustion to one tenant", () => {
	const { used, ceilings } = report.outcome.tokens;
	expect(used.busy).toBeLessThanOrEqual(ceilings.busy);
	expect(used.steady).toBeLessThanOrEqual(ceilings.steady);
	expect(used.quiet).toBeLessThanOrEqual(ceilings.quiet);
	expect(used.capped).toBeLessThanOrEqual(ceilings.capped);
	expect(owner("capped/developers").refused.budget).toBeGreaterThan(0);
	for (const name of ["busy/monorepo", "steady/alerts", "quiet/developers"])
		expect(owner(name).refused.budget).toBe(0);
});

it("rejects work before inference and stops calling a throttled provider", () => {
	const { outcome } = report;
	expect(outcome.refusedAfterInference).toBe(0);
	expect(outcome.refusedAtReservation).toBeGreaterThan(0);
	expect(outcome.providerCalls + outcome.refusedAtReservation).toBe(
		outcome.attempts,
	);
	expect(outcome.failures["provider cooling down"]).toBeGreaterThan(0);
	expect(outcome.throttledCalls).toBe(1);
	expect(outcome.timeouts).toBeGreaterThan(0);
	expect(outcome.abandonedSettlements).toBe(0);
	expect(report.host.deterministicChecks.samples).toBe(
		report.host.deterministicChecks.expected,
	);
});

it("drains the backlog after the burst and each fault", () => {
	expect(report.outcome.stages.at(-1)?.endBacklog).toBe(0);
	for (const recovery of Object.values(report.outcome.recoveryMs))
		expect(recovery).toBeLessThan(30_000);
});
