import { createHoboCli } from "@hobo/commands";
import { expect, it, vi } from "vitest";
import { scheduleGovernanceObserver } from "../src/governance.js";
import { restrictMonitoring } from "../src/monitoring.js";
import { createHoboMcpServer } from "../src/server.js";
import { authGranting } from "./helpers.js";

it("routes evidenced drift, budget, access and aging decisions once while leaving healthy providers alone", async () => {
	const sources = [
		"governance-drift",
		"governance-health",
		"governance-violations",
		"governance-budget",
		"governance-approvals",
	];
	const isCurrent = vi.fn(() => true);
	const auth = restrictMonitoring(authGranting(sources), {
		profile: "governance-observer",
		cwd: "/yard",
		camp: "prod",
		isCurrent,
	});
	const row = {
		seq: 1,
		evidence: "a".repeat(64),
		observedAtMs: 1,
		state: "unhealthy",
	} as const;
	const projections = Object.fromEntries(
		sources.map((source) => [
			source,
			async () => ({
				more: false,
				rows: [
					{
						...row,
						state:
							source === "governance-approvals"
								? "pending"
								: source === "governance-health"
									? "healthy"
									: row.state,
					},
				],
			}),
		]),
	);
	const drift = vi.fn(async ({ after }: { after: number }) => ({
		rows: [{ ...row, seq: after + 1 }],
		more: after === 0,
	}));
	const server = createHoboMcpServer({
		cli: createHoboCli(),
		projections: { ...projections, "governance-drift": drift },
	});
	const proposeOnce = vi.fn(async () => {});
	const unregister = vi.fn();
	const schedule = vi.fn(
		(_tick: (signal: AbortSignal) => Promise<void>) => unregister,
	);
	const stop = scheduleGovernanceObserver({
		server,
		auth,
		owner: "platform",
		now: () => 86400001,
		schedule,
		proposeOnce,
	});
	const tick = schedule.mock.calls[0]?.[0];
	await tick?.(new AbortController().signal);
	expect(proposeOnce).toHaveBeenCalledTimes(4);
	expect(proposeOnce).toHaveBeenCalledWith(
		expect.objectContaining({
			owner: "platform",
			evidence: row.evidence,
			source: "governance-drift",
			impact: expect.any(String),
			remediation: expect.any(String),
		}),
		expect.any(AbortSignal),
	);
	expect(drift).toHaveBeenCalledTimes(2);
	isCurrent.mockReturnValue(false);
	await tick?.(new AbortController().signal);
	expect(proposeOnce).toHaveBeenCalledTimes(4);
	stop();
	expect(unregister).toHaveBeenCalledOnce();
});
