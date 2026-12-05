import assert from "node:assert/strict";
import { it } from "node:test";
import { divertSaturatedPrBatch } from "../ci/route-runner.mts";
import {
	LABEL,
	LIMITS,
	NOW,
	readQueue,
	timelyJobs,
} from "./support/routing-regressions.ts";

it("#3488: an unreadable fleet page and no pickup never prove fleet capacity", async () => {
	const decision = await divertSaturatedPrBatch({
		read: readQueue(
			{ message: "runner page unavailable" },
			timelyJobs(["boat"]),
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
		candidates: [],
		publicRepository: true,
		runId: "no-pickup",
	});
	assert.equal(decision, undefined);
});
