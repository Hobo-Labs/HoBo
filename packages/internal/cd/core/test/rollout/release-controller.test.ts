import { describe, expect, it } from "vitest";
import { createReleaseController } from "../../src/rollout/release-controller.js";
import { createReleaseSignals } from "../../src/telemetry/release-signals.js";
import { everyFault, FAULTS } from "../faults.js";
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
	it("reconciles an accepted step under its current lease before releasing dependents, without resubmitting", async () => {
		const f = await fixture();
		const original = f.ports.provider;
		let ready = false;
		const fences: bigint[] = [];
		f.ports.provider = (step) =>
			step.stepId === "api"
				? {
						...original(step),
						async reconcile(ref, lease) {
							expect(ref.fence).toBe(lease.fence);
							expect(ref.requestDigest).toBe(step.configDigest);
							fences.push(ref.fence);
							return ready ? "verified" : "pending";
						},
					}
				: original(step);
		expect((await f.run()).steps.map((s) => s.status)).toEqual([
			"PENDING",
			"DEPENDENCY",
			"DEPENDENCY",
			"DEPENDENCY",
		]);
		expect(f.sent).toEqual(["api"]);
		ready = true;
		f.waiting.add("web");
		expect((await f.run()).state).toBe("partial");
		f.waiting.clear();
		expect((await f.run()).state).toBe("succeeded");
		expect(f.sent).toEqual(["api", "web", "ios", "android"]);
		expect(fences).toHaveLength(3);
		ready = false;
		expect((await f.run()).steps.map((s) => s.status)).toEqual([
			"PENDING",
			"DEPENDENCY",
			"DEPENDENCY",
			"DEPENDENCY",
		]);
		ready = true;
		expect((await f.run()).state).toBe("succeeded");
		expect(f.sent).toEqual(["api", "web", "ios", "android"]);
	});
	it("retains an origin hold and halts every dependent on breach", async () => {
		const f = await fixture();
		const signals = createReleaseSignals({
			store: f.ports.store,
			tenant: f.ctx.tenant,
			now: f.ctx.now,
		});
		f.blocked.add("api");
		expect((await f.run()).state).toBe("blocked");
		expect(f.sent).toEqual([]);
		const drift = await signals.collect(f.ctx);
		expect(
			drift.points.find((p) => p.attributes.condition === "unauthorized")
				?.value,
		).toBe(1);
		expect(
			drift.points.find((p) => p.attributes.decision === "drift")?.value,
		).toBe(1);
		f.blocked.clear();
		f.faults.add("api");
		expect((await f.run()).steps.map((s) => s.status)).toEqual([
			"HEALTH_BREACH",
			"DEPENDENCY",
			"DEPENDENCY",
			"DEPENDENCY",
		]);
		const cleared = await signals.collect(f.ctx);
		expect(
			cleared.points.find((p) => p.attributes.condition === "unauthorized")
				?.value,
		).toBe(0);
		expect(
			cleared.points.find((p) => p.attributes.decision === "resolved")?.value,
		).toBe(1);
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
	it("refuses changed assignments before control, lease or effect, including a change during authorization", async () => {
		const f = await fixture();
		const controller = createReleaseController(f.ports);
		const moved = {
			...f.plan,
			assignments: f.plan.assignments.map((s) => ({
				...s,
				recovery: "halt" as const,
			})),
		};
		expect((await controller.control(moved, true, 0, f.ctx)).ok).toBe(false);
		expect((await controller.advance(moved, f.policies, f.ctx)).ok).toBe(false);
		f.ports.dispatch = async () => {
			Object.assign(f.plan, { releaseId: "changed" });
			return true;
		};
		expect(await controller.advance(f.plan, f.policies, f.ctx)).toMatchObject({
			ok: false,
			reasons: [{ code: "STALE_PLAN" }],
		});
		expect(f.sent).toEqual([]);
	});
	it.each(FAULTS)(
		"handles %s during a check without revocation or a duplicate send",
		async (mode) => {
			const scenarios = await everyFault(
				async (faults, fault, at) => {
					const f = await fixture(true);
					f.waiting.add("first");
					const result = await createReleaseController({
						...f.ports,
						current: faults.guard("current", f.ports.current),
						dispatch: faults.guard("dispatch", f.ports.dispatch),
						inspect: faults.guard("inspect", f.ports.inspect),
						lease: faults.guard("lease", f.ports.lease),
						holds: faults.guard("holds", f.ports.holds),
					}).advance(f.plan, f.policies, { ...f.ctx, signal: faults.signal });
					const outcome = result.ok
						? result.value.steps.map((step) => step.status)
						: result.reasons.map((reason) => reason.code);
					expect(outcome, `${fault}@${at}`).not.toContain("REVOKED");
					if (faults.struck() === undefined) return;
					if (!result.ok)
						expect(outcome).toEqual([
							fault === "abort" ? "CANCELLED" : "AUTHORITY_UNAVAILABLE",
						]);
					else expect(outcome).toContain("UNKNOWN_OUTCOME");
					f.waiting.delete("first");
					await f.run();
					expect(new Set(f.sent).size, `${fault}@${at}`).toBe(f.sent.length);
				},
				[mode],
			);
			expect(scenarios).toBeGreaterThan(10);
		},
	);
	it.each(["plan", "policy"])(
		"refuses a changed %s during the final lease check before sending",
		async (change) => {
			const f = await fixture();
			const policy = f.policies.get("api");
			if (!policy) throw new Error("Missing policy");
			let intent = false;
			const append = f.ports.store.append.bind(f.ports.store);
			const result = await createReleaseController({
				...f.ports,
				store: {
					...f.ports.store,
					append: async (...args) => {
						const written = await append(...args);
						if (args[1][0]?.type === "release.OperationIntent") intent = true;
						return written;
					},
				},
				holds: async () => {
					if (intent) {
						if (change === "plan") Object.assign(f.plan, { generation: 4 });
						else Object.assign(policy, { revision: "changed" });
					}
					return true;
				},
			}).advance(f.plan, f.policies, f.ctx);
			expect(f.sent).toEqual([]);
			expect(result).toMatchObject({
				ok: false,
				reasons: [{ code: "STALE_PLAN" }],
			});
		},
	);
	it("rechecks the Camp lease after collecting health samples before advancing dependents", async () => {
		const f = await fixture(true);
		let lost = false;
		const result = await createReleaseController({
			...f.ports,
			observe: async (...args) => {
				const samples = await f.ports.observe(...args);
				lost = true;
				return samples;
			},
			holds: async (_, step) => step.stepId !== "first" || !lost,
		}).advance(f.plan, f.policies, f.ctx);
		expect(f.sent).toEqual(["first"]);
		expect(result).toMatchObject({
			ok: false,
			reasons: [{ code: "AUTHORITY_UNAVAILABLE" }],
		});
		expect((await f.run()).state).toBe("succeeded");
		expect(f.sent).toEqual(["first", "second", "last"]);
	});
	it("reports a plan that expires during a step as stale, never as revoked", async () => {
		let at = 0;
		for (let calls = 0; calls >= at; at++) {
			const f = await fixture(true);
			calls = 0;
			let elapsedMs = 0;
			const expiresNow = () => {
				if (calls++ === at) elapsedMs = 10_000;
			};
			const result = await createReleaseController({
				...f.ports,
				holds: async () => {
					expiresNow();
					return true;
				},
				observe: async (...args) => {
					const samples = await f.ports.observe(...args);
					expiresNow();
					return samples;
				},
			}).advance(f.plan, f.policies, {
				...f.ctx,
				now: () => f.ctx.now() + elapsedMs,
			});
			const outcomes = result.ok
				? result.value.steps.map((step) => step.status)
				: result.reasons.map((reason) => reason.code);
			expect(outcomes, `check ${at}`).not.toContain("REVOKED");
			if (elapsedMs)
				expect(
					outcomes.some(
						(outcome) =>
							outcome === "STALE_PLAN" || outcome === "UNKNOWN_OUTCOME",
					),
					`check ${at}`,
				).toBe(true);
			expect(new Set(f.sent).size).toBe(f.sent.length);
		}
		expect(at).toBeGreaterThan(5);
	});
	it("reports a lost Camp lease without a revocation or a duplicate send", async () => {
		let at = 0;
		for (let calls = 0; calls >= at; at++) {
			calls = 0;
			const f = await fixture(true);
			const result = await createReleaseController({
				...f.ports,
				holds: async (...held) => calls++ !== at && f.ports.holds(...held),
			}).advance(f.plan, f.policies, f.ctx);
			const outcome = result.ok
				? result.value.steps.map((step) => step.status)
				: result.reasons.map((reason) => reason.code);
			expect(outcome, `lost@${at}`).not.toContain("REVOKED");
			await f.run();
			expect(new Set(f.sent).size, `lost@${at}`).toBe(f.sent.length);
		}
		expect(at).toBeGreaterThan(5);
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
