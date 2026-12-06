import assert from "node:assert/strict";
import { it } from "node:test";
import { divertSaturatedPrBatch, type JsonValue } from "../ci/route-runner.mts";
import {
	external,
	LABEL,
	LIMITS,
	NOW,
	readQueue,
	runnerPage,
	timelyJobs,
} from "./support/routing-regressions.ts";

it("#3488: a saturated PR batch does not claim a busy pool's already claimed slot", async () => {
	const jobs: JsonValue[] = [
		...timelyJobs(["hobo", "boat"]),
		{
			id: 21099,
			run_id: 21,
			labels: ["hobo"],
			created_at: new Date(NOW - 30_000).toISOString(),
			status: "queued",
		},
	];
	const decision = await divertSaturatedPrBatch({
		authorizePrepaid: async () => true,
		read: readQueue(
			runnerPage({ label: "hobo", idle: 1 }, { label: "boat", idle: 1 }),
			jobs,
		),
		repository: "o/r",
		ownRunId: 99,
		labels: {
			fleet: "hobo",
			trunk: LABEL,
			local: "hobo-local-host",
			github: "ubuntu-24.04",
			box: "hobo-box",
		},
		fleetLabel: "hobo",
		localEnrolled: false,
		trunkLend: false,
		limits: LIMITS,
		now: () => NOW,
		sleep: async () => {},
		candidates: [external("boat", "boat")],
		publicRepository: true,
		runId: "claimed-slot",
	});
	assert.equal(decision?.runner, "boat");
});
