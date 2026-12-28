import { createHoboCli } from "@hobo/commands";
import { expect, it, vi } from "vitest";
import { startGovernanceObserver } from "../platform/governance-host.js";
import { restrictMonitoring } from "../src/monitoring.js";
import { createObservationBudget } from "../src/observations.js";
import { authGranting } from "./helpers.js";

function fixture() {
	let current = true;
	const auth = restrictMonitoring(
		authGranting(["governance-drift", "governance-health"]),
		{
			profile: "governance-observer",
			camp: "prod",
			cwd: "/yard",
			isCurrent: () => current,
		},
	);
	const unregister = vi.fn();
	const schedule = vi.fn(
		(_tick: (signal: AbortSignal) => Promise<void>) => unregister,
	);
	const options = {
		auth,
		owner: "platform",
		now: () => 2000,
		cli: createHoboCli(),
		auditSink: vi.fn(),
		observationBudget: createObservationBudget(),
		host: {
			observedAtMs: 1000,
			drift: vi.fn(async () => ({
				resources: ["private"],
				occurrence: "drift-1",
			})),
			health: vi.fn(async () => ({
				health: "healthy",
				occurrence: "health-1",
			})),
			measures: vi.fn(async () => ({
				overCost: true,
				occurrence: "measures-1",
			})),
		},
		schedule,
		proposeOnce: vi.fn(async () => {}),
	};
	return {
		options,
		unregister,
		revoke: () => {
			current = false;
		},
		tick: async () => {
			const callback = schedule.mock.calls[0]?.[0];
			if (!callback) throw new Error("Missing callback");
			await callback(new AbortController().signal);
		},
	};
}
it("routes only scoped findings through audited reads and stops once", async () => {
	const { options, unregister, tick } = fixture();
	const stop = startGovernanceObserver(options);
	await tick();
	expect(options.proposeOnce).toHaveBeenCalledTimes(1);
	expect(options.proposeOnce).toHaveBeenCalledWith(
		expect.objectContaining({
			owner: "platform",
			source: "governance-drift",
			evidence: expect.stringMatching(/^[a-f0-9]{64}$/),
		}),
		expect.any(AbortSignal),
	);
	expect(JSON.stringify(options.proposeOnce.mock.calls)).not.toContain(
		"private",
	);
	expect(options.host.measures).not.toHaveBeenCalled();
	expect(options.auditSink).toHaveBeenCalledTimes(2);
	stop();
	stop();
	await tick();
	expect(unregister).toHaveBeenCalledTimes(1);
	expect(options.host.drift).toHaveBeenCalledTimes(1);
});
it("refuses empty or revoked schedules and never releases a result after revocation", async () => {
	const { options, revoke, tick } = fixture();
	expect(() =>
		startGovernanceObserver({
			...options,
			host: { observedAtMs: 1000, measures: options.host.measures },
		}),
	).toThrow();
	expect(options.schedule).not.toHaveBeenCalled();
	options.host.drift.mockImplementationOnce(async () => {
		revoke();
		return { resources: ["private"], occurrence: "drift-1" };
	});
	const stop = startGovernanceObserver(options);
	await expect(tick()).rejects.toThrow(/revoked/);
	await expect(tick()).rejects.toThrow(/revoked/);
	expect(options.host.drift).toHaveBeenCalledTimes(1);
	expect(options.proposeOnce).not.toHaveBeenCalled();
	expect(() => startGovernanceObserver(options)).toThrow();
	stop();
});

async function proposed(input: {
	version: string;
	observedAtMs: number;
	occurrence: string;
	requestId: string;
	camp?: string;
}) {
	const auth = restrictMonitoring(
		authGranting([
			"governance-drift",
			"governance-health",
			"governance-violations",
			"governance-budget",
			"governance-approvals",
		]),
		{
			profile: "governance-observer",
			camp: input.camp ?? "prod",
			cwd: "/yard",
			version: input.version,
			isCurrent: () => true,
		},
	);
	const { occurrence } = input;
	const ids = new Map<string, string>();
	let tick: ((signal: AbortSignal) => Promise<void>) | undefined;
	const stop = startGovernanceObserver({
		auth,
		owner: "platform",
		now: () => input.observedAtMs,
		cli: createHoboCli(),
		auditSink: () => {},
		observationBudget: createObservationBudget(),
		host: {
			observedAtMs: input.observedAtMs,
			drift: async () => ({ resources: ["private"], occurrence }),
			health: async () => ({ health: "unhealthy", occurrence }),
			compliance: async () => ({
				state: "noncompliant",
				findings: ["private"],
				occurrence,
			}),
			measures: async () => ({ overCost: true, occurrence }),
			approvals: async () => [
				{ status: "pending", requestId: input.requestId, requestedAtMs: 1 },
			],
		},
		schedule: (run) => {
			tick = run;
			return () => {};
		},
		proposeOnce: async ({ id, source }) => {
			ids.set(source, id);
		},
	});
	await tick?.(new AbortController().signal);
	stop();
	return ids;
}
it("keeps a finding's proposal ID across restarts, grant versions and later snapshots", async () => {
	const day = 86400000;
	const seen = {
		version: "1",
		observedAtMs: day * 2,
		occurrence: "first",
		requestId: "a",
	};
	const first = await proposed(seen);
	expect(new Set(first.values()).size).toBe(5);
	expect(
		await proposed({ ...seen, version: "2", observedAtMs: day * 3 }),
	).toEqual(first);
	const others = await Promise.all([
		proposed({ ...seen, occurrence: "second", requestId: "b" }),
		proposed({ ...seen, camp: "staging" }),
	]);
	for (const other of others)
		for (const [source, id] of other) expect(id).not.toBe(first.get(source));
});

it("proposes an approval once it has waited half of the approval window", async () => {
	const waited = (observedAtMs: number) =>
		proposed({ version: "1", observedAtMs, occurrence: "a", requestId: "a" });
	expect((await waited(43200000)).has("governance-approvals")).toBe(false);
	expect((await waited(43200001)).has("governance-approvals")).toBe(true);
});
