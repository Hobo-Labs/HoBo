import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	type LedgerRun,
	parseLedgerRuns,
	REFRESH_AFTER_MS,
	refreshDecision,
} from "../ci/ledger-refresh.mts";

const NOW = Date.parse("2026-12-05T00:30:00Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const done = (createdAt: string, conclusion = "success"): LedgerRun => ({
	status: "completed",
	conclusion,
	createdAt,
});

describe("provider ledger refresh decision", () => {
	it("dispatches once the newest successful run is past the refresh age", () => {
		const decision = refreshDecision(
			[done(ago(REFRESH_AFTER_MS + 60_000)), done(ago(5 * 3600_000))],
			NOW,
		);
		assert.equal(decision.dispatch, true);
		assert.match(decision.reason, /51 min ago/u);
	});

	it("keeps a ledger refreshed inside the refresh age", () => {
		assert.equal(
			refreshDecision([done(ago(REFRESH_AFTER_MS - 60_000))], NOW).dispatch,
			false,
		);
	});

	it("ignores newer failed runs when judging freshness", () => {
		assert.equal(
			refreshDecision(
				[done(ago(60_000), "failure"), done(ago(3 * 3600_000))],
				NOW,
			).dispatch,
			true,
		);
	});

	it("never stacks a dispatch on a ledger run that is queued or running", () => {
		for (const status of [
			"queued",
			"in_progress",
			"waiting",
			"pending",
			"requested",
		])
			assert.equal(
				refreshDecision(
					[
						{ status, conclusion: null, createdAt: ago(0) },
						done(ago(3 * 3600_000)),
					],
					NOW,
				).dispatch,
				false,
				status,
			);
	});

	it("dispatches when the page holds no successful run", () => {
		assert.equal(refreshDecision([], NOW).dispatch, true);
	});

	it("parses only well-formed runs", () => {
		assert.deepEqual(
			parseLedgerRuns({
				workflow_runs: [
					{
						status: "completed",
						conclusion: "success",
						created_at: "2026-12-05T00:00:00Z",
					},
					{ status: "completed" },
					null,
				],
			}),
			[
				{
					status: "completed",
					conclusion: "success",
					createdAt: "2026-12-05T00:00:00Z",
				},
			],
		);
		assert.deepEqual(parseLedgerRuns(null), []);
	});
});
