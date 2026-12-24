import { describe, it } from "vitest";
import { live } from "./support/cd-yard-fixture.js";
import { killableYard, stopAt, timeout } from "./support/cd-yard-kill.js";

describe.concurrent("a Yard release host stopped by kill -9", () => {
	it(
		"refuses the same promotion again and lets a new plan replace it",
		async (test) => {
			const { expect } = test;
			const yard = await killableYard(test);
			const plan = await yard.operator.prepare(yard.one, live, "none");
			await yard.killDuring(plan, "execute", stopAt.beforeSending);
			expect(await yard.resubmitted(plan, "execute")).toEqual({
				stopped: "UNKNOWN_OUTCOME",
				reason: "UNKNOWN_OUTCOME",
			});
			expect(await yard.sets()).toHaveLength(0);
			expect(yard.sent()).toBe(0);
			const replacement = await yard.replace(yard.two, "none");
			expect(await replacement.settled()).toBe("settled");
			expect(await yard.sets()).toMatchObject([{ buildId: yard.two.buildId }]);
			expect(yard.sent()).toBe(2);
		},
		timeout,
	);

	it(
		"settles a recovery that landed without sending it",
		async (test) => {
			const { expect } = test;
			const yard = await killableYard(test);
			const first = await yard.ship(yard.one, "none");
			const bad = await yard.ship(yard.two, first, false);
			const plan = await yard.operator.prepare(
				yard.one,
				live,
				bad,
				undefined,
				first,
			);
			await yard.killDuring(plan, "recover", stopAt.setCreated);
			expect(await yard.resubmitted(plan, "recover")).toEqual({
				stopped: "UNKNOWN_OUTCOME",
				reason: "STALE_PLAN",
			});
			const [landed] = await yard.sets();
			if (!landed) throw new Error("Missing landed Set");
			expect((await yard.rollBack(landed.setId, "settle")).status).toBe(0);
			expect(await yard.sets()).toHaveLength(3);
			expect(yard.sent()).toBe(4);
		},
		timeout,
	);
});
