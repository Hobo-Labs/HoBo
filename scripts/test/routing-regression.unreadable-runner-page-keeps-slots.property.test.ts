import assert from "node:assert/strict";
import { it } from "node:test";
import fc from "fast-check";
import { type JsonValue, selfHostedLadder } from "../ci/route-runner.mts";
import {
	LABEL,
	LIMITS,
	NOW,
	readQueue,
	runnerPage,
	SEED,
	timelyJobs,
} from "./support/routing-regressions.ts";

it("4b6fabb07: an unreadable runner page never zeroes the pools; hobo and hobo-trunk still take jobs", async () => {
	const unauthorized = async (path: string): Promise<JsonValue> => {
		if (path.includes("/runners"))
			throw new Error("403 Resource not accessible");
		return readQueue(runnerPage(), timelyJobs([LABEL, "hobo"]))(path);
	};
	await fc.assert(
		fc.asyncProperty(fc.string(), async (runId) => {
			const decision = await selfHostedLadder({
				read: unauthorized,
				repository: "o/r",
				ownRunId: 99,
				now: () => NOW,
				fleetLabel: LABEL,
				peerPools: [{ label: "hobo", tier: "fleet" }],
				candidates: [],
				limits: LIMITS,
				publicRepository: true,
				runId,
				admitOnDemand: true,
			});
			assert.ok(
				decision !== undefined,
				"went GitHub-hosted with healthy pools",
			);
			assert.ok([LABEL, "hobo"].includes(decision.runner));
		}),
		{ seed: SEED + 17, numRuns: 40 },
	);
});
