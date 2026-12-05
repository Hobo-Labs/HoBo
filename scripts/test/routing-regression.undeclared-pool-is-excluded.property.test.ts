import assert from "node:assert/strict";
import { it } from "node:test";
import { divertSaturatedPrBatch } from "../ci/route-runner.mts";
import {
	LABEL,
	LIMITS,
	NOW,
	readQueue,
	runnerPage,
} from "./support/routing-regressions.ts";

it("#3492: an undeclared paid pool never enters the batch decision", async () => {
	const decision = await divertSaturatedPrBatch({
		read: readQueue(runnerPage({ label: "hobo-agent37", idle: 1 }), []),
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
		authorizePrepaid: async () => true,
		publicRepository: true,
	});
	assert.equal(decision, undefined);
});
