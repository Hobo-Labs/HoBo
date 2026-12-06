import assert from "node:assert/strict";
import { it } from "node:test";
import fc from "fast-check";
import { classifyPoolHealth } from "../ci/pool-routing.mts";
import { evidenceArb, RUNS, SEED } from "./support/routing-regressions.ts";

it("HOB-23: an unreadable job queue or a stale ledger is down, never assignable", () => {
	fc.assert(
		fc.property(evidenceArb, (evidence) => {
			assert.equal(
				classifyPoolHealth({ ...evidence, queueReadable: false }).state,
				"down",
			);
			assert.equal(
				classifyPoolHealth({ ...evidence, ledger: "stale" }).state,
				"down",
			);
		}),
		{ seed: SEED + 24, numRuns: RUNS },
	);
});
