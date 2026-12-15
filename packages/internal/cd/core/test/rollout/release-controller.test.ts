import { describe, expect, it } from "vitest";
import { createReleaseController } from "../../src/rollout/release-controller.js";
import { releaseFixture as fixture } from "./release-fixture.js";

describe("reviewed release graph", () => {
	it("keeps observed outcomes separate for independently approved destinations", async () => {
		const f = await fixture();
		f.waiting.add("ios");
		f.waiting.add("android");
		const result = await f.run();
		expect(result.state).toBe("partial");
		expect(result.steps.map((s) => s.status)).toEqual([
			"READY",
			"READY",
			"PENDING",
			"PENDING",
		]);
		f.waiting.delete("android");
		expect((await f.run()).steps.map((s) => s.status)).toEqual([
			"READY",
			"READY",
			"PENDING",
			"READY",
		]);
		expect(f.sent).toEqual(["api", "web", "ios", "android"]);
	});
	it("retains an origin hold and halts every dependent on breach", async () => {
		const f = await fixture();
		f.blocked.add("api");
		expect((await f.run()).state).toBe("blocked");
		expect(f.sent).toEqual([]);
		f.blocked.clear();
		f.faults.add("api");
		expect((await f.run()).steps.map((s) => s.status)).toEqual([
			"HEALTH_BREACH",
			"DEPENDENCY",
			"DEPENDENCY",
			"DEPENDENCY",
		]);
		f.faults.clear();
		await f.run();
		expect(f.sent).toEqual(["api"]);
	});
	it("checks 5, 25 and 100 percent after restarts and never resumes on an old webhook", async () => {
		const f = await fixture(true);
		f.waiting.add("first");
		f.waiting.add("second");
		const first = await f.run();
		expect(f.sent).toEqual(["first"]);
		const pause = await createReleaseController(f.ports).control(
			f.plan,
			true,
			first.version,
			f.ctx,
		);
		expect(pause.ok).toBe(true);
		f.waiting.delete("first");
		const paused = await f.run();
		expect(paused.state).toBe("paused");
		expect(
			(
				await createReleaseController(f.ports).control(
					f.plan,
					false,
					first.version,
					f.ctx,
				)
			).ok,
		).toBe(false);
		expect(f.sent).toEqual(["first"]);
		expect(
			(
				await createReleaseController(f.ports).control(
					f.plan,
					false,
					paused.version,
					f.ctx,
				)
			).ok,
		).toBe(true);
		expect((await f.run()).state).toBe("partial");
		expect(f.sent).toEqual(["first", "second"]);
		f.waiting.clear();
		expect((await f.run()).state).toBe("succeeded");
		expect((await f.run()).state).toBe("succeeded");
		expect(f.sent).toEqual(["first", "second", "last"]);
	});
	it("rejects a reordered graph, unsupported units, revoked permission and expired approval before send", async () => {
		const f = await fixture(true);
		const controller = createReleaseController(f.ports);
		const reversed = { ...f.plan, stepOrder: [...f.plan.stepOrder].reverse() };
		expect((await controller.advance(reversed, f.policies, f.ctx)).ok).toBe(
			false,
		);
		const unknown = {
			...f.plan,
			assignments: f.plan.assignments.map((s) => ({
				...s,
				exposure: { unit: "unknown" as const, percent: 100 },
			})),
		};
		expect((await controller.advance(unknown, f.policies, f.ctx)).ok).toBe(
			false,
		);
		f.ports.dispatch = async () => false;
		expect((await f.run()).state).toBe("blocked");
		f.time.advance(10000);
		expect((await controller.advance(f.plan, f.policies, f.ctx)).ok).toBe(
			false,
		);
		expect(f.sent).toEqual([]);
	});
});
