import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import {
	EpochMs,
	GhAccountId,
	GhActorId,
	GhRelayNodeId,
	GhRelayRouteFacts,
	GhRepoSlug,
	GhRunnerLabel,
	PositiveRunId,
} from "../src/domain/index.js";
import {
	createGhRelayRouteFactsFromStore,
	GhRelayRouteFactsFailClosed,
} from "../src/host/route-facts.js";
import type { StoreRouteFactsDeps } from "../src/relay-answer/store-facts.js";

const identity = {
	accountId: GhAccountId.make("acct-1"),
	repository: GhRepoSlug.make("octo/app"),
	actorId: GhActorId.make("42"),
};

const loadArgs = {
	...identity,
	context: {
		...identity,
		runId: PositiveRunId.make(43),
		runAttempt: PositiveRunId.make(2),
		jobName: "test",
		matrixLeg: null,
		isPrivate: false,
		isFork: false,
		event: "merge_group",
		runsOn: [GhRunnerLabel.make("hobo")],
		candidates: [],
		first: null,
		size: null,
		checkSteps: [],
		hasNonCheckSteps: false,
		pullRequestTitle: null,
		nowMs: EpochMs.make(Date.now()),
		claimNodeId: GhRelayNodeId.make("node"),
	},
};
const storeDeps = {
	accountId: "acct-1",
	fleet: undefined,
	machines: undefined,
	readers: async () => new Set(["42"]),
	spend: undefined,
	health: undefined,
	minutes: undefined,
	onWarning: undefined,
} satisfies StoreRouteFactsDeps;

describe("@hobo/ci-gh-actions host route facts store", () => {
	it("fail-closed adapter returns empty facts", async () => {
		const loaded = await Effect.runPromise(
			Effect.gen(function* () {
				const run = yield* GhRelayRouteFacts;
				return yield* run.loadFacts(loadArgs);
			}).pipe(Effect.provide(GhRelayRouteFactsFailClosed)),
		);
		expect(loaded).toEqual({ fleet: null, ownerCanRead: false });
	});

	it("store adapter maps fleet and ownerCanRead from readers", async () => {
		const loaded = await Effect.runPromise(
			Effect.gen(function* () {
				const run = yield* GhRelayRouteFacts;
				return yield* run.loadFacts(loadArgs);
			}).pipe(Effect.provide(createGhRelayRouteFactsFromStore(storeDeps))),
		);
		expect(loaded.ownerCanRead).toBe(true);
		expect(loaded.fleet).toBeNull();
	});
});
