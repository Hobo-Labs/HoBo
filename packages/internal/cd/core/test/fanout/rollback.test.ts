import { create } from "@bufbuild/protobuf";
import { expect, it, vi } from "vitest";
import {
	BuildSubject,
	DepartureAction,
	FanoutState,
	PlacementDecisionRecordSchema,
	PolicyMode,
	PromotionState,
	VerificationVerdict,
} from "../../src/_generated/cd_pb.js";
import { CD_DEFAULTS, CD_EVENTS } from "../../src/events.js";
import { createFanoutController } from "../../src/fanout/index.js";
import { pipelineNode, resolvedFor } from "../promotion/doubles.js";
import { harness } from "../promotion/harness.js";
import { camp, fid, MINUTE, TENANT } from "../promotion/store.js";
import {
	decisionOf,
	FakeInventory,
	FakeWindows,
	fanoutOf,
	healthy,
} from "./fakes.js";
import { idOf } from "./harness.js";

const CAMP = camp("c000");
const LATE = camp("c001");

async function fanout(seeded = true) {
	const h = harness({
		aggregate: {
			evaluate: async () => ({
				ok: true,
				value: { decisionId: "aggregate", camps: 1, cost: 0 },
			}),
		},
	});
	for (const build of ["f0", "f1", "f2"]) h.build.add(build);
	h.build.add("r1", { subject: BuildSubject.RAIL });
	for (const id of seeded ? [CAMP, LATE] : [])
		h.desired.seed(id, "f0", resolvedFor(id, "alpha", "f0"));
	h.pipelines.define("web", [pipelineNode("prod", { campIds: [CAMP, LATE] })]);
	h.pipelines.define(
		"rail",
		[pipelineNode("prod", { campIds: [CAMP], policyMode: PolicyMode.INFORM })],
		BuildSubject.RAIL,
	);
	h.pipelines.makeAvailable("rail", "prod", "r1");
	for (const build of ["f1", "f2"])
		h.pipelines.makeAvailable("web", "prod", build);
	const inventory = new FakeInventory();
	inventory.add(CAMP);
	inventory.add(LATE);
	const controller = createFanoutController({
		store: h.store,
		tenant: TENANT,
		now: h.clock.now,
		build: h.build,
		promotions: h.service,
		inventory,
		desired: h.desired,
		campPolicy: h.campPolicy,
		windows: new FakeWindows(),
		authorizer: h.authorizer,
		telemetry: h.telemetry,
	});
	const start = async (
		camps = 1,
		pipeline = "web",
		build = "f1",
		idempotencyKey = "fanout",
	) => {
		const started = await controller.start(
			{
				pipeline,
				node: "prod",
				buildId: fid(build),
				decision: create(PlacementDecisionRecordSchema, {
					...decisionOf(camps, camps),
					pipeline,
				}),
				fanout: fanoutOf({ maxFailuresPercent: 0, maxConcurrency: 1 }),
				departure: DepartureAction.ORPHAN_DATA,
				idempotencyKey,
			},
			h.ctx(),
		);
		if (!started.ok) throw new Error(started.reasons[0]?.message);
		return idOf(started.value);
	};
	const running = async () => (await h.desired.current(CAMP))?.buildId;
	const promote = (build: string) =>
		h.service.promote(
			{
				buildId: fid(build),
				targets: [CAMP],
				idempotencyKey: `promote-${build}`,
				pipeline: "web",
				node: "prod",
			},
			h.ctx(),
		);
	return { h, inventory, controller, start, running, promote };
}

it("leaves the restored build in place when a failed promotion already compensated its Camp", async () => {
	const { h, controller, start, running } = await fanout();
	h.verification.verdict = VerificationVerdict.FAIL;
	const id = await start();
	expect(await running()).toBe("f0");

	const rolled = await controller.rollback(id, "bad release", h.ctx());

	expect(rolled.ok && rolled.value.state).toBe(FanoutState.ROLLED_BACK);
	expect(await running()).toBe("f0");
});

it.each(["gate", "apply", "record"] as const)(
	"restores the Camp on a retry after the first rollback stopped at %s",
	async (stop) => {
		const { h, controller, start, running, promote } = await fanout();
		const id = await start();
		expect(await running()).toBe("f1");
		const offline = new Error("offline");
		if (stop === "gate")
			vi.spyOn(h.gate, "evaluate").mockRejectedValueOnce(offline);
		if (stop === "apply")
			vi.spyOn(h.desired, "apply").mockRejectedValueOnce(offline);
		let recording = stop !== "record";
		const append = h.store.append.bind(h.store);
		vi.spyOn(h.store, "append").mockImplementation(async (...args) => {
			const [, events] = args;
			if (
				!recording &&
				events.some((event) => event.type === CD_EVENTS.EnvPromoteRolledBack)
			)
				throw offline;
			return append(...args);
		});
		const stopped = await controller.rollback(id, "bad release", h.ctx());
		expect(stopped.ok).toBe(false);
		expect((await controller.get(id))?.state).toBe(FanoutState.HALTED);

		recording = true;
		h.clock.advance(CD_DEFAULTS.leaseTtlMs);
		const retried = await controller.rollback(id, "bad release", h.ctx());

		expect(retried.ok && retried.value.state).toBe(FanoutState.ROLLED_BACK);
		expect(await running()).toBe("f0");
		const next = await promote("f2");
		expect(next.ok && next.value.state).toBe(PromotionState.PROMOTED);
	},
);

it("stays retryable while the slot's promotion can still deploy the build", async () => {
	const { h, controller, start, running } = await fanout();
	h.gate.window = {
		open: false,
		rollbackAllowed: true,
		activeFreezes: [],
		overrides: [],
	};
	const id = await start();
	expect(await running()).toBe("f0");

	const early = await controller.rollback(id, "bad release", h.ctx());
	expect(early.ok).toBe(false);
	expect(await running()).toBe("f0");
	h.gate.window = { ...h.gate.window, open: true };
	await h.service.tick(h.ctx());
	expect(await running()).toBe("f1");
	const retried = await controller.rollback(id, "bad release", h.ctx());

	expect(retried.ok && retried.value.state).toBe(FanoutState.ROLLED_BACK);
	expect(await running()).toBe("f0");
});

it("stops a completed fan-out from catching up after its rollback is refused", async () => {
	const { h, inventory, controller, start } = await fanout();
	inventory.setStatus(LATE, healthy(LATE, [], false));
	const id = await start(2);
	h.clock.advance(MINUTE);
	await controller.tick(h.ctx());
	expect((await controller.get(id))?.state).toBe(FanoutState.COMPLETED);
	vi.spyOn(h.gate, "evaluate").mockRejectedValueOnce(new Error("offline"));

	const refused = await controller.rollback(id, "bad release", h.ctx());
	expect(refused.ok).toBe(false);
	inventory.setStatus(LATE, healthy(LATE));
	await controller.tick(h.ctx());

	expect((await controller.get(id))?.state).toBe(FanoutState.HALTED);
	expect((await h.desired.current(LATE))?.buildId).toBe("f0");
	expect((await controller.rollback(id, "bad release", h.ctx())).ok).toBe(true);
});

it("finds a live promotion whose binding to the slot was never written", async () => {
	const { h, controller, start } = await fanout();
	h.gate.window = {
		open: false,
		rollbackAllowed: true,
		activeFreezes: [],
		overrides: [],
	};
	const append = h.store.append.bind(h.store);
	vi.spyOn(h.store, "append").mockImplementation(async (...args) => {
		if (JSON.stringify(args[1]).includes('"outcome":"bound"'))
			throw new Error("offline");
		return append(...args);
	});
	const id = await start();
	expect(await h.service.list({ campId: CAMP })).toHaveLength(1);

	const rolled = await controller.rollback(id, "bad release", h.ctx());

	expect(rolled.ok).toBe(false);
	expect((await controller.get(id))?.state).toBe(FanoutState.HALTED);
});

it.each([true, false])(
	"leaves a healthy application promotion alone when a Rail fan-out is rolled back (Rail bound: $0)",
	async (bound) => {
		const { h, controller, start, running, promote } = await fanout();
		if (!bound)
			vi.spyOn(h.campPolicy, "bind").mockResolvedValueOnce({
				ok: false,
				reasons: [],
			});
		const id = await start(1, "rail", "r1");
		expect((await h.campPolicy.binding(CAMP))?.buildId ?? "").toBe(
			bound ? "r1" : "",
		);
		expect((await promote("f1")).ok).toBe(true);

		const rolled = await controller.rollback(id, "bad policy", h.ctx());

		expect(rolled.ok && rolled.value.state).toBe(FanoutState.ROLLED_BACK);
		expect((await h.campPolicy.binding(CAMP))?.buildId ?? "").toBe("");
		expect(await running()).toBe("f1");
	},
);

it("skips an earlier Set of the same build when it rolls back a Camp", async () => {
	const { h, controller, start, running } = await fanout();
	const id = await start();
	h.desired.seed(CAMP, "f1", resolvedFor(CAMP, "alpha", "f1"));

	const rolled = await controller.rollback(id, "bad release", h.ctx());

	expect(rolled.ok && rolled.value.state).toBe(FanoutState.ROLLED_BACK);
	expect(await running()).toBe("f0");
});

it.each([1, 2])(
	"zeroes the rollout of a first deploy and restores nothing when its %i Sets all hold the build",
	async (sets) => {
		const { h, controller, start, running } = await fanout(false);
		h.verification.pending = true;
		if (sets === 2) h.desired.seed(CAMP, "f1", resolvedFor(CAMP, "alpha"));
		const id = await start();
		expect(await h.desired.history(CAMP)).toHaveLength(sets);
		const zeroed = vi.spyOn(h.rollouts, "rollback");

		const rolled = await controller.rollback(id, "bad release", h.ctx());

		expect(zeroed).toHaveBeenCalledTimes(1);
		expect(!rolled.ok && rolled.reasons[0]?.code).toBe(
			"rollback-no-predecessor",
		);
		expect(await running()).toBe("f1");
		expect(await h.desired.history(CAMP)).toHaveLength(sets);
		expect((await controller.get(id))?.state).toBe(FanoutState.HALTED);
	},
);

it.each(["before", "after"] as const)(
	"does not hold back a newer fan-out started %s the rollback of a completed one is refused",
	async (order) => {
		const { h, controller, start, running } = await fanout();
		const settle = async () => {
			for (let i = 0; i < 4; i += 1) {
				h.clock.advance(MINUTE);
				await controller.tick(h.ctx());
				await h.service.tick(h.ctx());
			}
		};
		const older = await start(2);
		await settle();
		expect((await controller.get(older))?.state).toBe(FanoutState.COMPLETED);
		const refuse = async () => {
			vi.spyOn(h.gate, "evaluate").mockRejectedValueOnce(new Error("offline"));
			expect((await controller.rollback(older, "bad", h.ctx())).ok).toBe(false);
			expect((await controller.get(older))?.state).toBe(FanoutState.HALTED);
		};
		if (order === "after") await refuse();
		h.verification.pending = true;
		const newer = await start(2, "web", "f2", "newer");
		expect((await controller.get(newer))?.pending).toEqual([LATE]);
		expect(await running()).toBe("f2");
		if (order === "before") await refuse();

		h.verification.pending = false;
		await settle();

		expect((await controller.get(newer))?.state).toBe(FanoutState.COMPLETED);
		expect((await controller.get(older))?.state).toBe(FanoutState.HALTED);
		const rolled = await controller.rollback(older, "bad", h.ctx());
		expect(rolled.ok && rolled.value.state).toBe(FanoutState.ROLLED_BACK);
		expect(await running()).toBe("f2");
		expect((await h.desired.current(LATE))?.buildId).toBe("f2");
	},
);

it("does not undo a newer Set that lands while a rollback is being prepared", async () => {
	const { h, controller, start, running } = await fanout();
	const id = await start();
	const read = h.desired.current.bind(h.desired);
	vi.spyOn(h.desired, "current").mockImplementationOnce(async (campId) => {
		const seen = await read(campId);
		h.desired.seed(CAMP, "f2", resolvedFor(CAMP, "alpha", "f2"));
		return seen;
	});

	expect((await controller.rollback(id, "bad", h.ctx())).ok).toBe(false);

	expect(await running()).toBe("f2");
	expect((await controller.rollback(id, "bad", h.ctx())).ok).toBe(true);
	expect(await running()).toBe("f2");
});
