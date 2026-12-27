import { create } from "@bufbuild/protobuf";
import type { FenceToken } from "@hobo/core";
import { afterEach, expect, it, vi } from "vitest";
import { SetRecordSchema } from "../../src/_generated/cd_pb.js";
import type { CampReconciler, RolloutTrials } from "../../src/ports.js";
import {
	CANARY_TRIAL_EVENT,
	type CanaryTrialRecord,
	canaryTrialStream,
	readCanaryTrials,
} from "../../src/rollout/canary-trial.js";
import { createCdService } from "../../src/service/service.js";
import { createClock, createJournal } from "../journal.js";
import {
	asCamp,
	asReconciler,
	fakeFacade,
	fakeReconciler,
	principal,
} from "./fakes.js";

const digest = "a".repeat(64);

async function hosted(stepTimeoutMs: number) {
	vi.useFakeTimers({
		toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
	});
	const clock = createClock();
	const store = createJournal(clock, "reconcile");
	const campId = asCamp("stage-a");
	const reserved: CanaryTrialRecord = {
		receipt: digest,
		incident: digest,
		ceiling: digest,
		scope: digest,
		evidence: digest,
		rolloutId: `rollout-${"b".repeat(32)}`,
		current: "set-2",
		predecessor: "set-1",
		mode: "manual",
		operator: "ops",
		grantId: "proposal_1",
		grantExpiresAtMs: clock.now() + 600_000,
		reservedAtMs: clock.now(),
		deadlineAtMs: clock.now() + 60_000,
		state: "reserved",
		atMs: clock.now(),
		verified: false,
	};
	await store.append(
		canaryTrialStream("one", campId),
		[{ type: CANARY_TRIAL_EVENT, data: reserved }],
		{ expectedSeq: 0, actor: principal, tenant: "one", fenceToken: 1n },
	);
	const hang = () => new Promise<never>(() => undefined);
	const restore = vi
		.fn<RolloutTrials["restore"]>()
		.mockImplementationOnce(hang)
		.mockResolvedValue("restored");
	const trials: RolloutTrials = {
		live: async () => undefined,
		target: async () => undefined,
		outcome: async () => "open",
		void: async () => "voided",
		reduce: async () => false,
		restore,
	};
	const measure = vi.fn(hang);
	const cd = fakeFacade();
	cd.hangStep("sources");
	const reconciler: CampReconciler = Object.assign(
		fakeReconciler("conductor", [campId]),
		{
			held: () => ({
				reconcilerId: asReconciler("conductor"),
				campId,
				holderId: "host-2",
				fence: 2n as FenceToken,
				expiresAtMs: Number.MAX_SAFE_INTEGER,
			}),
		},
	);
	const service = createCdService({
		store,
		tenant: "one",
		now: clock.now,
		cd: {
			...cd,
			desired: {
				...cd.desired,
				current: async () =>
					create(SetRecordSchema, {
						campId,
						setId: "set-2",
						buildId: `sha256:${digest}`,
					}),
			},
			rollouts: { ...cd.rollouts, trials },
		},
		principal,
		reconcilers: [reconciler],
		retention: [],
		tickIntervalMs: 1000,
		stepTimeoutMs,
		canaryTrials: [
			{
				campId,
				environment: "staging",
				agent: { kind: "agent", id: "trial-agent" },
				operator: "ops",
				observer: "edge-probe",
				policyDigest: `sha256:${digest}`,
				mode: "manual",
				durationMs: 60_000,
				advise: hang,
				measure,
				authorize: hang,
			},
		],
	});
	const health = () =>
		service
			.health()
			.checks.find(({ name }) => name === `canary-trial:${campId}`);
	void service.start();
	return { clock, store, campId, restore, measure, health };
}

afterEach(() => {
	vi.useRealTimers();
});

it("restores an open trial on its own timer while a delivery step hangs", async () => {
	const { clock, store, campId, restore, health } = await hosted(600_000);
	await vi.advanceTimersByTimeAsync(2000);
	expect(health()).toMatchObject({ ok: true, detail: "reduced" });
	clock.advance(60_000);
	await vi.advanceTimersByTimeAsync(75_000);
	expect(restore).toHaveBeenCalledTimes(2);
	expect(await readCanaryTrials(store, "one", campId)).toMatchObject({
		attempts: [{ state: "restored" }],
	});
	clock.advance(300_001);
	await vi.advanceTimersByTimeAsync(2000);
	expect(health()).toMatchObject({ ok: false });
});

it("measures again after a measurement that never answered", async () => {
	const { measure } = await hosted(5000);
	await vi.advanceTimersByTimeAsync(9000);
	expect(measure.mock.calls.length).toBeGreaterThan(1);
});
