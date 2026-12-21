import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { test } from "vitest";
import {
	GhRelayRouter,
	GhRelayRouterState,
	RouteGhJob,
} from "../src/domain/GhRelayRouter.aggregate.js";

const now = DateTime.makeUnsafe(1000);
const repository = "octo/app";
const state = Schema.decodeSync(GhRelayRouterState)({
	...GhRelayRouter.definition.initial,
	orders: [
		{
			repository,
			order: {
				steps: [
					{ key: "machine", minutesLimitPercent: null, spendLimitCents: null },
				],
				skipUnhealthy: true,
				autoSizeVcpus: 2,
				retry: { enabled: false, target: "other", maxRetries: 1 },
			},
		},
	],
});
for (const firstFree of [0, 127]) {
	const command = Schema.decodeSync(RouteGhJob)({
		_tag: "RouteGhJob",
		aggregateId: "acct",
		jobId: "job",
		context: {
			accountId: "acct",
			repository,
			runId: 1,
			runAttempt: 1,
			jobName: "build",
			matrixLeg: null,
			isPrivate: true,
			isFork: false,
			actorId: "42",
			runsOn: ["hobo/machine=self-hosted"],
			candidates: [],
			first: null,
			size: null,
			checkSteps: [],
			hasNonCheckSteps: false,
			pullRequestTitle: null,
			nowMs: 1000,
			claimNodeId: "bench",
		},
		machines: Array.from({ length: 128 }, (_, i) => ({
			machineId: `m-${i}`,
			name: `machine-${i}`,
			runsOnLabel: `hobo-machine-${i}`,
			labels: ["self-hosted"],
			slots: 1,
			busy: i < firstFree ? 1 : 0,
			paused: false,
			online: true,
			sharing: "only_me",
			ownerId: "42",
			ownerCanRead: true,
			isolatedContainer: false,
			adopted: false,
		})),
		fleet: null,
	});
	const run = () => GhRelayRouter.predict(state, command, { now });
	const result = run();
	if (
		result._tag !== "Accepted" ||
		!result.events.some(
			(e) =>
				e._tag === "GhRouteDecisionRecorded" &&
				e.machineId === `m-${firstFree}`,
		)
	)
		throw new Error("Wrong machine");
	test(`route to machine ${firstFree + 1} of 128`, async ({ bench }) => {
		const measurement = await bench(
			`route to machine ${firstFree + 1} of 128`,
			() => {
				run();
			},
		).run();
		console.log(measurement.name, measurement.latency.p50 * 1000, "µs median");
	});
}
