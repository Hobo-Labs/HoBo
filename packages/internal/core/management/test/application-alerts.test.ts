import { expect, it } from "vitest";
import {
	type ApplicationObservation,
	applicationAlerts,
} from "../src/operations.js";
import { healthy, now } from "./support/application.js";

const minute = 60_000;
const failures = {
	disk: { disk: { usedMiB: 95, totalMiB: 100 } },
	reachability: { reachability: "unreachable" },
	backup: { backup: "failed" },
} satisfies Record<string, Partial<ApplicationObservation>>;
const at = (
	index: number,
	change: Partial<ApplicationObservation>,
): ApplicationObservation => ({
	...healthy,
	backup: "verified",
	evidenceRef: `probe-${index}`,
	observedAtMs: now + index * minute,
	...change,
});
const alerts = (...changes: Partial<ApplicationObservation>[]) =>
	applicationAlerts(
		changes.map((change, index) => at(index, change)),
		now * 2,
	);

it.each(["disk", "reachability", "backup"] as const)(
	"keeps one %s alert across repeated failures, clears it on recovery and opens a new one later",
	(condition) => {
		const failed = failures[condition];
		const [first, ...others] = alerts(failed, failed, failed);
		expect(others).toEqual([]);
		expect(first).toMatchObject({
			condition,
			failures: 3,
			openedAtMs: now,
			lastSeenAtMs: now + 2 * minute,
		});
		expect(alerts(failed)[0]?.alertId).toBe(first?.alertId);
		expect(alerts(failed, failed, failed, {})).toEqual([]);
		const [again] = alerts(failed, {}, failed);
		expect(again?.failures).toBe(1);
		expect(again?.alertId).not.toBe(first?.alertId);
	},
);

it("neither opens nor clears an alert on a value that was not measured", () => {
	const { disk, backup, ...seen } = at(1, { reachability: "unknown" });
	expect(applicationAlerts([seen], now * 2)).toEqual([]);
	const open = applicationAlerts(
		[
			at(0, { ...failures.disk, ...failures.reachability, ...failures.backup }),
			seen,
		],
		now * 2,
	);
	expect(open.map((alert) => [alert.condition, alert.failures])).toEqual([
		["disk", 1],
		["reachability", 1],
		["backup", 1],
	]);
});

it("clears a backup alert on a completed backup that was not restored", () => {
	expect(alerts(failures.backup, { backup: "completed" })).toEqual([]);
});

it("clears an unreachable alert once the owner stops the installation", () => {
	const lost = failures.reachability;
	expect(alerts(lost, { ...lost, install: "starting" })).toHaveLength(1);
	expect(alerts(lost, { ...lost, install: "stopped" })).toEqual([]);
});

it("orders and deduplicates the history, ignores the future and refuses another deployment", () => {
	const failed = [0, 1, 2].map((index) => at(index, failures.disk));
	const recovered = at(3, {});
	expect(applicationAlerts([recovered, ...failed], now * 2)).toEqual([]);
	expect(
		applicationAlerts([...failed, ...failed, recovered], now + 2 * minute),
	).toMatchObject([{ failures: 3 }]);
	const tied = [
		{ ...at(4, {}), evidenceRef: "probe-a" },
		{ ...at(4, failures.disk), evidenceRef: "probe-b" },
	];
	expect(applicationAlerts(tied, now * 2)).toEqual(
		applicationAlerts(tied.toReversed(), now * 2),
	);
	expect(() =>
		applicationAlerts(
			[at(0, {}), at(1, { scope: { ...healthy.scope, tenant: "other" } })],
			now * 2,
		),
	).toThrow(/mixes deployments/);
});
