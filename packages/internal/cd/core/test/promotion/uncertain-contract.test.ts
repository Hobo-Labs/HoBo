import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntimeLocalEventStore } from "@hobo/runtime-local";
import { describe, expect, it, onTestFinished } from "vitest";
import {
	BuildSubject,
	PolicyMode,
	PromotionState,
	VerificationVerdict,
} from "../../src/_generated/cd_pb.js";
import {
	createTrailsMigrations,
	type DataMigrationRun,
	MIGRATION_LABEL,
	type TrailsContractState,
} from "../../src/adapters/trails.js";
import { CD_DEFAULTS } from "../../src/events.js";
import type { SetId } from "../../src/ports.js";
import { PROMOTION_REASON } from "../../src/promotion/index.js";
import { foldPromotion, recordOf, STEP } from "../../src/promotion/state.js";
import { pipelineNode, resolvedFor } from "./doubles.js";
import { harness } from "./harness.js";
import { camp, fid, pid } from "./store.js";

const DEV = camp("dev-1");
const PROD = camp("dev-2");
const COMPLETED: DataMigrationRun = {
	status: "completed",
	dualWindowOpen: false,
	blockedReasons: [],
};

type Reading = TrailsContractState | "offline";
type Resumed = "holds" | "completes" | "reverses";

async function diedInContract(atDeath: Reading) {
	const dir = mkdtempSync(join(tmpdir(), "hobo-cd-uncertain-contract-"));
	const first = createRuntimeLocalEventStore({ dataDir: dir });
	const second = createRuntimeLocalEventStore({ dataDir: dir });
	onTestFinished(() => {
		first.close();
		second.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const trail = {
		reading: atDeath,
		resumed: "completes" as Resumed,
		contracts: 0,
		alive: false,
	};
	let died = () => {};
	const death = new Promise<void>((resolve) => {
		died = resolve;
	});
	const trails = createTrailsMigrations({
		async execute({ phase }) {
			if (phase === "expand") return COMPLETED;
			trail.contracts += 1;
			if (trail.alive) {
				if (trail.resumed === "holds") return { ...COMPLETED, status: "held" };
				trail.reading =
					trail.resumed === "completes" ? "contracted" : "not-contracted";
				return trail.resumed === "completes"
					? COMPLETED
					: { ...COMPLETED, status: "rolled-back" };
			}
			died();
			return new Promise(() => {});
		},
		async contractState() {
			if (trail.reading === "offline") throw new Error("connection terminated");
			return trail.reading;
		},
	});
	const h = harness({ trails });
	h.build.add("f0");
	h.build.add("f1", { labels: { [MIGRATION_LABEL]: "orders-v2" } });
	const base = h.desired.seed(DEV, "f0", resolvedFor(DEV, "alpha", "f0"));
	h.desired.seed(PROD, "f0", resolvedFor(PROD, "alpha", "f0"));
	h.verification.verdictByCamp.set(PROD, VerificationVerdict.UNSPECIFIED);
	void h
		.withStore(first)
		.promote(
			{ buildId: fid("f1"), targets: [PROD, DEV], idempotencyKey: "m" },
			h.ctx(),
		);
	await death;
	h.clock.advance(CD_DEFAULTS.leaseTtlMs);
	trail.alive = true;
	const service = h.withStore(second);
	const [promotion] = await service.list();
	if (!promotion) throw new Error("expected a journaled promotion");
	const promotionId = pid(promotion.promotionId);
	const undo = {
		async rollback(key = "rb") {
			const outcome = await service.rollback(
				{
					campId: DEV,
					reason: "bad release",
					idempotencyKey: key,
					toSetId: base.setId as SetId,
				},
				h.ctx(),
			);
			return outcome.ok ? [] : outcome.reasons;
		},
		async abort() {
			const outcome = await service.abort?.(
				{ promotionId, reason: "bad release" },
				h.ctx(),
			);
			if (!outcome?.ok) throw new Error("expected the abort to be recorded");
			return outcome.value.reasons;
		},
		async restore() {
			h.verification.verdictByCamp.set(PROD, VerificationVerdict.FAIL);
			h.build.unusable.add("f1");
			await service.tick(h.ctx());
			return (await service.get(promotionId))?.reasons ?? [];
		},
	};
	const recorded = async (step: string) => {
		let count = 0;
		for await (const event of second.read(`cd-promotion-${promotionId}`))
			if (event.meta?.idempotencyKey === `step:${DEV}:${step}`) count += 1;
		return count;
	};
	const running = async () => (await h.desired.current(DEV))?.buildId;
	const events = async () => {
		const all = [];
		for await (const event of second.read(`cd-promotion-${promotionId}`))
			all.push(event);
		return all;
	};
	return { h, service, trail, undo, recorded, running, promotionId, events };
}

describe.each(["rollback", "abort", "restore"] as const)("%s", (action) => {
	it("keeps the Set and records the contract that finished before the worker died", async () => {
		const { undo, recorded, running, trail } =
			await diedInContract("contracted");
		const reasons = await undo[action]();
		expect(await running()).toBe("f1");
		expect(reasons.map(({ code }) => code)).toContain(
			PROMOTION_REASON.rollbackPastContract,
		);
		expect(await recorded(STEP.contracted)).toBe(1);
		expect(trail.contracts).toBe(1);
	});

	it.each(["in-progress", "offline"] as const)(
		"keeps the Set while the contract reads %s and names the next step",
		async (reading) => {
			const { undo, recorded, running, trail } = await diedInContract(reading);
			trail.resumed = "holds";
			const refusal = (await undo[action]()).find(
				({ code }) => code === PROMOTION_REASON.contractUncertain,
			);
			expect(await running()).toBe("f1");
			expect(refusal?.message).toContain("orders-v2");
			expect(refusal?.remediation).toMatch(/Trails/u);
			expect(await recorded(STEP.contracted)).toBe(0);
		},
	);

	it("restores the earlier Set when Trails shows that the contract changed nothing", async () => {
		const { undo, running, trail } = await diedInContract("not-contracted");
		await undo[action]();
		expect(await running()).toBe("f0");
		expect(trail.contracts).toBe(1);
	});
});

it("records a finished contract once after a restart, without running it again", async () => {
	const { h, service, trail, recorded, running } =
		await diedInContract("contracted");
	for (let i = 0; i < 3; i += 1) await service.tick(h.ctx());
	expect(await recorded(STEP.contracted)).toBe(1);
	expect(trail.contracts).toBe(1);
	expect(await running()).toBe("f1");
});

it("does not run a contract whose result cannot be read until it can", async () => {
	const { h, service, trail, recorded } = await diedInContract("offline");
	await service.tick(h.ctx());
	h.clock.advance(CD_DEFAULTS.leaseRenewMs);
	await service.tick(h.ctx());
	expect(trail.contracts).toBe(1);
	expect(await recorded(STEP.contracted)).toBe(0);
	trail.reading = "in-progress";
	h.clock.advance(CD_DEFAULTS.leaseRenewMs * 2);
	await service.tick(h.ctx());
	expect(trail.contracts).toBe(2);
	expect(await recorded(STEP.contracted)).toBe(1);
});

describe.each(["abort", "restore"] as const)("a waiting %s", (action) => {
	it.each([
		{ resumed: "completes", kept: "f1", contracted: 1 },
		{ resumed: "reverses", kept: "f0", contracted: 0 },
	] as const)(
		"drives an unfinished contract on, then settles on $kept when Trails $resumed it",
		async ({ resumed, kept, contracted }) => {
			const { h, service, undo, trail, recorded, running, promotionId } =
				await diedInContract("in-progress");
			trail.resumed = "holds";
			await undo[action]();
			expect((await service.get(promotionId))?.state).not.toBe(
				PromotionState.FAILED,
			);
			trail.resumed = resumed;
			for (let i = 0; i < 3; i += 1) {
				h.clock.advance(CD_DEFAULTS.leaseRenewMs * 4);
				await service.tick(h.ctx());
			}
			expect(await running()).toBe(kept);
			expect((await service.get(promotionId))?.state).toBe(
				PromotionState.FAILED,
			);
			expect(await recorded(STEP.contracted)).toBe(contracted);
		},
	);

	it.each([
		{ reading: "not-contracted", kept: "f0" },
		{ reading: "contracted", kept: "f1" },
	] as const)(
		"asks again after a failed read and settles on $kept once it reads $reading",
		async ({ reading, kept }) => {
			const { h, service, undo, trail, running, promotionId } =
				await diedInContract("offline");
			await undo[action]();
			trail.reading = reading;
			await service.tick(h.ctx());
			expect(await running()).toBe("f1");
			h.clock.advance(CD_DEFAULTS.leaseRenewMs);
			await service.tick(h.ctx());
			expect(await running()).toBe(kept);
			expect((await service.get(promotionId))?.state).toBe(
				PromotionState.FAILED,
			);
			expect(trail.contracts).toBe(1);
		},
	);
});

it("accepts a refused rollback again under its own key once Trails can answer", async () => {
	const { undo, trail, running } = await diedInContract("offline");
	expect((await undo.rollback()).map(({ code }) => code)).toEqual([
		PROMOTION_REASON.contractUncertain,
	]);
	trail.reading = "not-contracted";
	expect(await undo.rollback()).toEqual([]);
	expect(await running()).toBe("f0");
});

it("aborts at once after a held contract that changed nothing", async () => {
	const { h, service, undo, trail, running } =
		await diedInContract("not-contracted");
	trail.resumed = "holds";
	await service.tick(h.ctx());
	expect(trail.contracts).toBe(2);
	await undo.abort();
	expect(await running()).toBe("f0");
	expect(trail.contracts).toBe(2);
});

it.each(["offline", "in-progress"] as const)(
	"lets a newer build replace a Camp whose aborted contract reads %s, then settles",
	async (reading) => {
		const { h, service, undo, trail, running, promotionId } =
			await diedInContract(reading);
		trail.resumed = "holds";
		await undo.abort();
		const { contracts } = trail;
		h.build.add("f2");
		await service.promote(
			{ buildId: fid("f2"), targets: [DEV], idempotencyKey: "next" },
			h.ctx(),
		);
		expect(await running()).toBe("f2");
		h.clock.advance(CD_DEFAULTS.leaseRenewMs);
		await service.tick(h.ctx());
		expect(await running()).toBe("f2");
		expect(trail.contracts).toBe(contracts);
		const settled = await service.get(promotionId);
		expect(settled?.state).toBe(PromotionState.FAILED);
		expect(settled?.reasons.map(({ code }) => code)).toContain(
			PROMOTION_REASON.contractUncertain,
		);
	},
);

it("still reports a finished contract after a newer build replaced the Camp", async () => {
	const { h, service, undo, recorded, running, promotionId } =
		await diedInContract("contracted");
	await service.tick(h.ctx());
	expect(await recorded(STEP.contracted)).toBe(1);
	h.build.add("f2");
	await service.promote(
		{ buildId: fid("f2"), targets: [DEV], idempotencyKey: "next" },
		h.ctx(),
	);
	expect(await running()).toBe("f2");
	await undo.abort();
	await service.tick(h.ctx());
	expect(await running()).toBe("f2");
	expect(
		(await service.get(promotionId))?.reasons.map(({ code }) => code),
	).toContain(PROMOTION_REASON.rollbackPastContract);
});

it.each([STEP.restored, STEP.compensated])(
	"stops reporting an uncertain contract once the Camp is %s",
	async (step) => {
		const { undo, promotionId, events } =
			await diedInContract("not-contracted");
		await undo.abort();
		const all = await events();
		const at = all.findIndex(
			({ meta }) => meta?.idempotencyKey === `step:${DEV}:${STEP.compensated}`,
		);
		const last = all[at];
		if (!last) throw new Error("expected the Camp to be compensated");
		const codes = (journal: typeof all) => {
			const view = foldPromotion(promotionId, journal);
			return view ? recordOf(view).reasons.map(({ code }) => code) : [];
		};
		const before = all.slice(0, at);
		expect(codes(before)).toContain(PROMOTION_REASON.contractUncertain);
		expect(
			codes([
				...before,
				{ ...last, data: { ...last.data, step: `${DEV}|${step}` } },
			]),
		).not.toContain(PROMOTION_REASON.contractUncertain);
	},
);

it("undoes a Rail without asking about a contract, because no Set moves", async () => {
	const { h, service, running } = await diedInContract("offline");
	await service.tick(h.ctx());
	h.pipelines.define(
		"rail",
		[
			pipelineNode("inform", {
				campIds: [DEV],
				policyMode: PolicyMode.INFORM,
			}),
		],
		BuildSubject.RAIL,
	);
	h.build.add("r1", { subject: BuildSubject.RAIL });
	h.pipelines.makeAvailable("rail", "inform", "r1");
	const bound = await service.promote(
		{
			buildId: fid("r1"),
			targets: [DEV],
			idempotencyKey: "rail",
			pipeline: "rail",
			node: "inform",
		},
		h.ctx(),
	);
	if (!bound.ok) throw new Error("expected the Rail to bind");
	expect((await h.campPolicy.binding(DEV))?.buildId).toBe("r1");
	const undone = await service.rollback(
		{
			campId: DEV,
			reason: "bad Rail",
			idempotencyKey: "undo-rail",
			promotionId: pid(bound.value.promotionId),
		},
		h.ctx(),
	);
	expect(undone.ok).toBe(true);
	expect((await h.campPolicy.binding(DEV))?.buildId).toBe("");
	expect(await running()).toBe("f1");
});
