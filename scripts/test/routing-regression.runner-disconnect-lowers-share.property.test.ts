import assert from "node:assert/strict";
import { it } from "node:test";
import fc from "fast-check";
import { HEALTHY_POOL_PICKUP_RATIO } from "../ci/pool-routing.mts";
import {
	type JsonValue,
	MAX_DISCONNECT_LOOKUPS,
	observeSelfHostedPools,
} from "../ci/route-runner.mts";
import {
	LIMITS,
	NOW,
	RUNS,
	readQueue,
	runnerPage,
	SEED,
} from "./support/routing-regressions.ts";

const LOCAL = "hobo-local-host";
const ago = (seconds: number) => new Date(NOW - seconds * 1000).toISOString();
const DISCONNECT =
	"The self-hosted runner lost communication with the server. Verify the machine is running and has a healthy network connection.";

it("HOBO-872: confirmed runner disconnects lower the share of the pool that owns the runner, whatever label the job asked for", async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.integer({ min: 0, max: 12 }),
			fc.array(fc.constantFrom(LOCAL, "ubuntu-24.04"), {
				maxLength: MAX_DISCONNECT_LOOKUPS,
			}),
			fc.integer({ min: 0, max: 2 }),
			async (timely, lostLabels, codeFailures) => {
				const finished = (
					id: number,
					label: string,
					conclusion: "success" | "failure",
					steps: JsonValue[],
				): JsonValue => ({
					id,
					run_id: 21,
					labels: [label],
					runner_name: `hobo-local-${id}`,
					created_at: ago(1200),
					started_at: ago(1190),
					completed_at: ago(300),
					status: "completed",
					conclusion,
					steps,
				});
				const failedStep = { name: "Test", conclusion: "failure" };
				const jobs = [
					...Array.from({ length: timely }, (_, at) =>
						finished(100 + at, LOCAL, "success", []),
					),
					...lostLabels.map((label, at) =>
						finished(200 + at, label, "failure", []),
					),
					...Array.from({ length: codeFailures }, (_, at) =>
						finished(300 + at, LOCAL, "failure", [failedStep]),
					),
				];
				const queue = readQueue(runnerPage({ label: LOCAL, idle: 1 }), jobs);
				const annotationReads: string[] = [];
				const [pool] = await observeSelfHostedPools({
					read: async (path) => {
						if (!path.includes("/annotations")) return queue(path);
						annotationReads.push(path);
						return [{ message: DISCONNECT }];
					},
					repository: "o/r",
					ownRunId: 99,
					now: () => NOW,
					fleetLabel: undefined,
					localLabel: LOCAL,
					candidates: [],
					limits: LIMITS,
					publicRepository: true,
				});
				const pickups = timely + codeFailures;
				const ratio = pickups / (pickups + lostLabels.length);
				if (pickups + lostLabels.length > 0)
					assert.equal(
						pool?.trafficShare,
						ratio >= HEALTHY_POOL_PICKUP_RATIO ? 1 : ratio,
					);
				assert.equal(annotationReads.length, lostLabels.length);
			},
		),
		{ seed: SEED + 40, numRuns: RUNS },
	);
});
