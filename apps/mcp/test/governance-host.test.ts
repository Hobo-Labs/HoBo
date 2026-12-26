import { createHoboCli } from "@hobo/commands";
import { expect, it, vi } from "vitest";
import { startGovernanceObserver } from "../src/governance-host.js";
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
			drift: vi.fn(async () => ({ resources: ["private"] })),
			health: vi.fn(async () => ({ health: "healthy" })),
			measures: vi.fn(async () => ({ overCost: true })),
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
		return { resources: ["private"] };
	});
	const stop = startGovernanceObserver(options);
	await expect(tick()).rejects.toThrow(/revoked/);
	await expect(tick()).rejects.toThrow(/revoked/);
	expect(options.host.drift).toHaveBeenCalledTimes(1);
	expect(options.proposeOnce).not.toHaveBeenCalled();
	expect(() => startGovernanceObserver(options)).toThrow();
	stop();
});
