import { PROMOTION_REASON } from "@hobo/cd-core/promotion";
import { describe, it } from "vitest";
import { live } from "./support/cd-yard-fixture.js";
import { killableYard, stopAt, timeout } from "./support/cd-yard-kill.js";

describe.concurrent("a Yard release stopped by kill -9 at every other point", () => {
	it.for([
		{
			point: "promotionRequested",
			created: 0,
			stopped: "never-started",
			reason: "CONFLICT",
		},
		{
			point: "deltaOpened",
			created: 0,
			stopped: "UNKNOWN_OUTCOME",
			reason: "UNKNOWN_OUTCOME",
		},
		{
			point: "setCreated",
			created: 1,
			stopped: "UNKNOWN_OUTCOME",
			reason: "UNKNOWN_OUTCOME",
		},
	] as const)(
		"replaces a promotion stopped at $point",
		{ timeout },
		async ({ point, created, stopped, reason }, test) => {
			const { expect } = test;
			const yard = await killableYard(test);
			const first = await yard.ship(yard.one, "none");
			const plan = await yard.operator.prepare(yard.two, live, first);
			await yard.killDuring(plan, "execute", stopAt[point]);
			expect(await yard.resubmitted(plan, "execute")).toEqual({
				stopped,
				reason,
			});
			const [current] = await yard.sets();
			if (!current) throw new Error("Missing current Set");
			expect(await yard.sets()).toHaveLength(1 + created);
			expect((await yard.rollBack(current.setId, "settle")).status).toBe(0);
			expect(await yard.sets()).toHaveLength(1 + created);
			expect(yard.sent()).toBe(2);
			const replacement = await yard.replace(yard.three, current.setId);
			expect(await replacement.settled()).toBe("settled");
			expect(yard.sent()).toBe(4);
		},
	);

	it.for([
		{ point: "beforeSending", reason: "UNKNOWN_OUTCOME" },
		{ point: "deltaOpened", reason: "UNKNOWN_OUTCOME" },
		{ point: "setCreated", reason: "STALE_PLAN" },
	] as const)(
		"replaces a recovery stopped at $point",
		{ timeout },
		async ({ point, reason }, test) => {
			const { expect } = test;
			const yard = await killableYard(test);
			const first = await yard.ship(yard.one, "none");
			const bad = await yard.ship(yard.two, first);
			const plan = await yard.operator.prepare(
				yard.one,
				live,
				bad,
				undefined,
				first,
			);
			await yard.killDuring(plan, "recover", stopAt[point]);
			expect(await yard.resubmitted(plan, "recover")).toEqual({
				stopped: "UNKNOWN_OUTCOME",
				reason,
			});
			const before = await yard.sets();
			const [current] = before;
			if (!current) throw new Error("Missing current Set");
			expect(before).toHaveLength(reason === "STALE_PLAN" ? 3 : 2);
			expect((await yard.rollBack(current.setId, "settle")).status).toBe(0);
			expect(await yard.sets()).toHaveLength(before.length);
			expect(yard.sent()).toBe(4);
			const replacement = await yard.replace(yard.three, current.setId);
			expect(await replacement.settled()).toBe("settled");
			expect(yard.sent()).toBe(6);
		},
	);

	it("settles a stopped recovery to the Set that completed a contract and still refuses to cross it", {
		timeout,
	}, async (test) => {
		const { expect } = test;
		const yard = await killableYard(test, 2, true);
		const { before, migrated, latest } = await yard.shipPastContract();
		const plan = await yard.operator.prepare(
			yard.moved,
			live,
			latest,
			undefined,
			migrated,
		);
		await yard.killDuring(plan, "recover", stopAt.setCreated);
		expect(await yard.resubmitted(plan, "recover")).toEqual({
			stopped: "UNKNOWN_OUTCOME",
			reason: "STALE_PLAN",
		});
		const [current] = await yard.sets();
		expect(current?.buildId).toBe(yard.moved.buildId);
		const crossed = await yard.rollBack(before, "cross");
		expect(crossed.output).toContain(PROMOTION_REASON.rollbackPastContract);
		expect(crossed.output).toContain(latest);
		expect((await yard.rollBack(latest, "later")).status).toBe(0);
		expect((await yard.sets())[0]?.buildId).toBe(yard.three.buildId);
	});

	it("finishes a stopped rollback command once with its own key", {
		timeout,
	}, async (test) => {
		const { expect } = test;
		const yard = await killableYard(test);
		const first = await yard.ship(yard.one, "none");
		await yard.ship(yard.two, first);
		await yard.rollBack(first, "incident", stopAt.deltaOpened);
		expect((await yard.rollBack(first, "incident")).output).toContain(
			PROMOTION_REASON.campHeld,
		);
		await yard.claimExpires();
		expect((await yard.rollBack(first, "incident")).status).toBe(0);
		expect((await yard.rollBack(first, "incident")).status).toBe(0);
		expect(await yard.sets()).toHaveLength(3);
	});

	it("keeps a recovery waiting until a stopped rollback is settled", {
		timeout,
	}, async (test) => {
		const { expect } = test;
		const yard = await killableYard(test);
		const first = await yard.ship(yard.one, "none");
		const bad = await yard.ship(yard.two, first);
		await yard.rollBack(first, "incident", stopAt.deltaOpened);
		const plan = await yard.operator.prepare(
			yard.one,
			live,
			bad,
			undefined,
			first,
		);
		const recovery = await yard.waiting(plan, "recover");
		expect(await yard.sets()).toHaveLength(2);
		await recovery.claimExpires();
		expect(await recovery.ended()).toBe("settled");
		expect(await yard.sets()).toHaveLength(3);
		expect(yard.sent()).toBe(6);
	});
});
