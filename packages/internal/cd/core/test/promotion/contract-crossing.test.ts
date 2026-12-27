import { create } from "@bufbuild/protobuf";
import { describe, expect, it, vi } from "vitest";
import {
	DeltaRecordSchema,
	PromotionState,
	SetOrigin,
	VerificationVerdict,
} from "../../src/_generated/cd_pb.js";
import {
	createTrailsMigrations,
	MIGRATION_LABEL,
	type TrailsContractState,
} from "../../src/adapters/trails.js";
import { CD_EVENTS } from "../../src/events.js";
import type { PromoteRequest, SetId } from "../../src/ports.js";
import { PROMOTION_REASON } from "../../src/promotion/index.js";
import { pipelineNode } from "./doubles.js";
import { harness } from "./harness.js";
import { camp, fid } from "./store.js";

const DEV = camp("dev-1");
const PROD = camp("dev-2");
const HOUR = 3_600_000;

function shop(soakMs?: number, idPerBuild = false) {
	const trail = {
		reading: "contracted" as TrailsContractState | "offline",
		finishes: true,
		contracts: 0,
		readings: new Map<string, TrailsContractState | "offline">(),
	};
	const trails = createTrailsMigrations({
		async execute({ phase }) {
			if (phase === "contract") trail.contracts += 1;
			return {
				status: phase === "expand" || trail.finishes ? "completed" : "held",
				dualWindowOpen: false,
				blockedReasons: [],
			};
		},
		async contractState({ migrationId }) {
			const reading = trail.readings.get(migrationId) ?? trail.reading;
			if (reading === "offline") throw new Error("journal offline");
			return reading;
		},
	});
	const h = harness({
		trails: {
			...trails,
			async migrationFor(input) {
				const found = await trails.migrationFor(input);
				const { buildId } = input.build;
				return found && idPerBuild
					? { ...found, migrationId: `${found.migrationId}-${buildId}` }
					: found;
			},
		},
	});
	const node =
		soakMs === undefined ? undefined : { pipeline: "shop", node: "dev" };
	if (node)
		h.pipelines.define(node.pipeline, [
			pipelineNode(node.node, {
				campIds: [DEV],
				requiredSoakMs: BigInt(soakMs ?? 0),
			}),
		]);
	const running = async () => {
		const set = await h.desired.current(DEV);
		return { build: set?.buildId, set: set?.setId as SetId };
	};
	const promote = async (
		id: string,
		migration = "",
		more: Partial<PromoteRequest> = {},
	) => {
		h.build.add(
			id,
			migration ? { labels: { [MIGRATION_LABEL]: migration } } : {},
		);
		h.clock.advance(1_000);
		if (node) h.pipelines.makeAvailable(node.pipeline, node.node, id);
		const promoted = await h.service.promote(
			{
				buildId: fid(id),
				targets: [DEV],
				idempotencyKey: id,
				...node,
				...more,
			},
			h.ctx(),
		);
		if (!promoted.ok) throw new Error("expected the promotion to start");
		await h.service.tick(h.ctx());
		const { set } = await running();
		return { set, promotionId: promoted.value.promotionId };
	};
	let keys = 0;
	const back = async (toSetId?: SetId) => {
		keys += 1;
		h.clock.advance(1_000);
		const outcome = await h.service.rollback(
			{
				campId: DEV,
				reason: "bad release",
				idempotencyKey: `back-${keys}`,
				...(toSetId !== undefined && { toSetId }),
			},
			h.ctx(),
		);
		return outcome.ok ? undefined : outcome.reasons[0];
	};
	return { h, trail, running, promote, back };
}

describe("a rollback that crosses an earlier contract", () => {
	it("is refused, and names the promotion, the reason and the nearest safe Set", async () => {
		const { promote, back, running } = shop();
		const a = await promote("fa");
		const b = await promote("fb", "orders-v2");
		await promote("fc");
		await promote("fd");
		const refusal = await back(a.set);
		expect((await running()).build).toBe("fd");
		expect(refusal?.code).toBe(PROMOTION_REASON.rollbackPastContract);
		expect(refusal?.message).toContain(b.promotionId);
		expect(refusal?.message).toContain("orders-v2");
		expect(refusal?.message).toContain(a.set);
		expect(refusal?.remediation).toContain(`Roll back to Set ${b.set}`);
		expect(await back(b.set)).toBeUndefined();
		expect((await running()).build).toBe("fb");
	});

	it("is reviewed by the same rule, and the gate learns which contracts the restored Set follows", async () => {
		const { h, promote, back } = shop();
		const a = await promote("fa");
		const b = await promote("fb", "orders-v2");
		const c = await promote("fc");
		const review = (toSetId: SetId) =>
			h.service.reviewRollback({ campId: DEV, toSetId }, h.ctx());
		const follows = { safe: true, followedContracts: ["orders-v2"] };
		expect(await review(a.set)).toEqual({ safe: false, safeSetId: b.set });
		expect(await review(b.set)).toEqual(follows);
		for (const { set } of [b, c]) {
			expect(await back(set)).toBeUndefined();
			expect(h.gate.calls.at(-1)?.followedContracts).toEqual(["orders-v2"]);
		}
		expect(await review(b.set)).toEqual(follows);
	});

	it.each([
		["offline", { safe: false }],
		["in-progress", { safe: false }],
		["not-contracted", { safe: true, followedContracts: [] }],
		["contracted", { safe: false }],
	] as const)(
		"reviews an unrecorded contract that reads %s without recording it",
		async (reading, expected) => {
			const { h, trail, promote } = shop();
			const a = await promote("fa");
			trail.finishes = false;
			const b = await promote("fb", "orders-v2");
			trail.reading = reading;
			const before = h.store.all.length;
			const review = (toSetId: SetId) =>
				h.service.reviewRollback({ campId: DEV, toSetId }, h.ctx());
			expect(await review(a.set)).toEqual(expected);
			expect(await review(b.set)).toEqual({
				safe: true,
				followedContracts: reading === "contracted" ? ["orders-v2"] : [],
			});
			expect(h.store.all).toHaveLength(before);
		},
	);

	it("reports the contracts seen during the review, even if Trails advances on the next read", async () => {
		const { h, trail, promote } = shop();
		await promote("fa");
		trail.finishes = false;
		const b = await promote("fb", "orders-v2");
		vi.spyOn(trail.readings, "get").mockReturnValueOnce("in-progress");
		const review = () =>
			h.service.reviewRollback({ campId: DEV, toSetId: b.set }, h.ctx());
		expect(await review()).toEqual({ safe: true, followedContracts: [] });
		expect(await review()).toEqual({
			safe: true,
			followedContracts: ["orders-v2"],
		});
	});

	it("refuses a contract that completes while the rollback Delta opens", async () => {
		const { h, trail, promote, back, running } = shop();
		const a = await promote("fa");
		trail.finishes = false;
		const b = await promote("fb", "orders-v2");
		trail.reading = "not-contracted";
		const open = h.desired.open.bind(h.desired);
		vi.spyOn(h.desired, "open").mockImplementationOnce(async (delta) => {
			const result = await open(delta);
			trail.reading = "contracted";
			return result;
		});
		const calls = h.gate.calls.length;
		expect((await back(a.set))?.code).toBe(
			PROMOTION_REASON.rollbackPastContract,
		);
		expect(h.gate.calls).toHaveLength(calls);
		expect((await running()).set).toBe(b.set);
		expect(await h.desired.pending(DEV)).toBeUndefined();
	});

	it("names the newest of two contracts and a Set that follows both", async () => {
		const { h, promote, back } = shop();
		const a = await promote("fa");
		const b = await promote("fb", "orders-v2");
		const c = await promote("fc", "orders-v3");
		const d = await promote("fd");
		await promote("fe");
		for (const { set } of [a, b]) {
			const refusal = await back(set);
			expect(refusal?.message).toContain(c.promotionId);
			expect(refusal?.remediation).toContain(`Roll back to Set ${c.set}`);
		}
		h.build.unusable.add("fc");
		expect((await back(a.set))?.remediation).toContain(
			`Roll back to Set ${d.set}`,
		);
		h.build.unusable.add("fd");
		expect((await back(a.set))?.remediation).toMatch(/^No recorded Set/u);
	});

	it.each([
		{ reading: "in-progress", code: PROMOTION_REASON.contractUncertain },
		{ reading: "offline", code: PROMOTION_REASON.contractUncertain },
		{ reading: "contracted", code: PROMOTION_REASON.rollbackPastContract },
		{ reading: "not-contracted", code: undefined },
	] as const)(
		"asks Trails about an unfinished contract that reads $reading",
		async ({ reading, code }) => {
			const { trail, promote, back, running } = shop();
			const a = await promote("fa");
			trail.finishes = false;
			const b = await promote("fb", "orders-v2");
			await promote("fc");
			trail.reading = reading;
			const refusal = await back(a.set);
			expect(refusal?.code).toBe(code);
			expect((await running()).build).toBe(code ? "fc" : "fa");
			if (code) expect(refusal?.message).toContain(b.promotionId);
		},
	);

	it("follows a rolled-back Set to the Set it restored", async () => {
		const { h, trail, promote, back, running } = shop(HOUR);
		const a = await promote("fa");
		const b = await promote("fb", "orders-v2");
		expect(await back(a.set)).toBeUndefined();
		const restored = (await running()).set;
		expect(await back(b.set)).toBeUndefined();
		h.clock.advance(2 * HOUR);
		await h.service.tick(h.ctx());
		expect(trail.contracts).toBe(1);
		for (const target of [undefined, a.set, restored])
			expect((await back(target))?.code).toBe(
				PROMOTION_REASON.rollbackPastContract,
			);
		expect((await back(a.set))?.remediation).toMatch(/^No recorded Set/u);
		expect((await running()).build).toBe("fb");
	});

	it("still allows an earlier build that was promoted after the contract", async () => {
		const { promote, back, running } = shop();
		await promote("fa");
		await promote("fb", "orders-v2");
		const again = await promote("fa", "", { idempotencyKey: "fa-again" });
		await promote("fc");
		expect(await back(again.set)).toBeUndefined();
		expect((await running()).build).toBe("fa");
	});

	it.each([false, true])(
		"counts builds that carry one migration as one contract (id per build: %s)",
		async (idPerBuild) => {
			const { trail, promote, back, running } = shop(undefined, idPerBuild);
			const a = await promote("fa");
			trail.finishes = false;
			const b = await promote("fb", "orders-v2");
			trail.reading = "not-contracted";
			expect(await back(a.set)).toBeUndefined();
			trail.finishes = true;
			await promote("fb2", "orders-v2");
			trail.reading = "contracted";
			const c = await promote("fc");
			await promote("fd");
			expect((await back(a.set))?.code).toBe(
				PROMOTION_REASON.rollbackPastContract,
			);
			expect(await back(c.set)).toBeUndefined();
			expect(await back(b.set)).toBeUndefined();
			expect((await running()).build).toBe("fb");
		},
	);

	it.each(["offline", "in-progress"] as const)(
		"is not blocked by a reversed contract that reads %s after the Camp left it",
		async (reading) => {
			const { trail, promote, back, running } = shop();
			const a = await promote("fa");
			trail.finishes = false;
			await promote("fb", "orders-v2");
			trail.reading = "not-contracted";
			expect(await back(a.set)).toBeUndefined();
			const c = await promote("fc");
			await promote("fd");
			trail.reading = reading;
			expect(await back(c.set)).toBeUndefined();
			expect((await running()).build).toBe("fc");
		},
	);

	it("refuses a build promoted after the contract started while its result is unknown", async () => {
		const { trail, promote, back, running } = shop();
		await promote("fa");
		trail.finishes = false;
		const b = await promote("fb", "orders-v2");
		const again = await promote("fa", "", { idempotencyKey: "fa-again" });
		await promote("fc");
		trail.reading = "offline";
		const refusal = await back(again.set);
		expect(refusal?.code).toBe(PROMOTION_REASON.contractUncertain);
		expect(refusal?.remediation).toContain(`Roll back to Set ${b.set}`);
		trail.reading = "not-contracted";
		expect(await back(again.set)).toBeUndefined();
		expect((await running()).build).toBe("fa");
	});

	it("asks when an equal Set was also promoted after the Camp left the migration", async () => {
		const { trail, promote, back, running } = shop();
		const a = await promote("fa");
		trail.finishes = false;
		await promote("fb", "orders-v2");
		const x = await promote("fx");
		trail.reading = "not-contracted";
		expect(await back(a.set)).toBeUndefined();
		await promote("fx", "", { idempotencyKey: "fx-again" });
		await promote("fc");
		expect(await back(x.set)).toBeUndefined();
		trail.reading = "offline";
		expect((await back(a.set))?.code).toBe(PROMOTION_REASON.contractUncertain);
		expect((await running()).build).toBe("fx");
	});

	it("follows the Set a rollback named, not an equal earlier one", async () => {
		const { promote, back, running } = shop();
		const a = await promote("fa");
		await promote("fb", "orders-v2");
		const again = await promote("fa", "", { idempotencyKey: "fa-again" });
		await promote("fc");
		expect(await back(again.set)).toBeUndefined();
		const d = await promote("fd");
		await promote("fe");
		expect(await back(d.set)).toBeUndefined();
		expect((await running()).build).toBe("fd");
		expect((await back(a.set))?.code).toBe(
			PROMOTION_REASON.rollbackPastContract,
		);
	});

	it("names a safe Set that also follows the contracts the target follows", async () => {
		const { trail, promote, back } = shop();
		const a = await promote("fa");
		trail.finishes = false;
		await promote("fb", "orders-v2");
		trail.reading = "not-contracted";
		expect(await back(a.set)).toBeUndefined();
		trail.finishes = true;
		const c = await promote("fc", "users-v2");
		const both = await promote("fb2", "orders-v2");
		await promote("fd");
		const refusal = await back(c.set);
		expect(refusal?.message).toContain(both.promotionId);
		expect(refusal?.remediation).toContain(`Roll back to Set ${both.set}`);
		expect(await back(both.set)).toBeUndefined();
	});

	it("refuses an earlier build that was promoted before the contract ran", async () => {
		const { h, promote, back, running } = shop(HOUR);
		await promote("fa");
		const b = await promote("fb", "orders-v2");
		const again = await promote("fa", "", { idempotencyKey: "fa-again" });
		await promote("fb3", "orders-v2");
		h.clock.advance(2 * HOUR);
		await h.service.tick(h.ctx());
		const refusal = await back(again.set);
		expect(refusal?.code).toBe(PROMOTION_REASON.rollbackPastContract);
		expect(refusal?.remediation).toContain(`Roll back to Set ${b.set}`);
		expect((await running()).build).toBe("fb3");
	});

	it.each([
		{ done: "fb", other: "fb2" },
		{ done: "fb2", other: "fb" },
	])(
		"asks about every started contract of a migration ($done completed)",
		async ({ done, other }) => {
			const { trail, promote, back } = shop(undefined, true);
			const a = await promote("fa");
			trail.finishes = false;
			const ids = {
				fb: (await promote("fb", "orders-v2")).promotionId,
				fb2: (await promote("fb2", "orders-v2")).promotionId,
			};
			trail.readings.set(`orders-v2-${fid(done)}`, "contracted");
			trail.readings.set(`orders-v2-${fid(other)}`, "offline");
			const refusal = await back(a.set);
			expect(refusal?.code).toBe(PROMOTION_REASON.rollbackPastContract);
			expect(refusal?.message).toContain(done === "fb" ? ids.fb : ids.fb2);
		},
	);

	it.each(["", "current"])(
		"keeps the traffic of a rollout when the rest of it is before a contract (target: %s)",
		async (target) => {
			const { h, trail, promote, back, running } = shop();
			const a = await promote("fa");
			trail.finishes = false;
			await promote("fb", "orders-v2");
			trail.reading = "not-contracted";
			expect(await back(a.set)).toBeUndefined();
			trail.reading = "contracted";
			h.verification.verdictByCamp.set(DEV, VerificationVerdict.UNSPECIFIED);
			const c = await promote("fc");
			const before = h.rollouts.rollbacks.length;
			const refusal = await back(target === "" ? ("" as SetId) : c.set);
			expect(refusal?.code).toBe(
				target === "" ? PROMOTION_REASON.rollbackPastContract : undefined,
			);
			expect(h.rollouts.rollbacks).toHaveLength(before);
			expect((await running()).build).toBe("fc");
		},
	);

	it("does not name a Set that was superseded before it qualified", async () => {
		const { h, promote, back, running } = shop();
		const a = await promote("fa");
		await promote("fb", "orders-v2");
		h.build.unusable.add("fb");
		const drive = async (id: string) => {
			const { promotionId } = await promote(id, "", { driverOnly: true });
			const own = promotionId as Parameters<typeof h.service.get>[0];
			await h.service.tick(h.ctx(), {
				promotionId: own,
				allowDriverOnly: true,
			});
			return { id: own, ...(await running()) };
		};
		h.verification.verdictByCamp.set(DEV, VerificationVerdict.UNSPECIFIED);
		const c = await drive("fc");
		expect(c.build).toBe("fc");
		h.verification.verdictByCamp.delete(DEV);
		h.clock.advance(HOUR);
		const d = await drive("fd");
		expect(d.build).toBe("fd");
		expect((await h.service.get(c.id))?.state).toBe(PromotionState.SUPERSEDED);
		await promote("fe");
		expect((await running()).build).toBe("fe");
		expect((await back(a.set))?.remediation).toContain(
			`Roll back to Set ${d.set}`,
		);
	});

	it("does not name a Set that serves nothing as the safe one", async () => {
		const { h, promote, back } = shop();
		const a = await promote("fa");
		await promote("fb", "orders-v2");
		const gone = await promote("fc");
		const d = await promote("fd");
		await promote("fe");
		const stored = h.desired.sets.get(gone.set);
		if (!stored) throw new Error("the Set is missing");
		stored.set.origin = SetOrigin.DEPARTURE;
		h.build.unusable.add("fb");
		expect((await back(a.set))?.remediation).toContain(
			`Roll back to Set ${d.set}`,
		);
	});

	it("does not name a Set that failed as the safe one", async () => {
		const { h, promote, back, running } = shop();
		const a = await promote("fa");
		h.verification.verdictByCamp.set(DEV, VerificationVerdict.FAIL);
		await promote("fb", "orders-v2");
		expect((await running()).build).toBe("fa");
		h.verification.verdictByCamp.delete(DEV);
		const fixed = await promote("fb2", "orders-v2");
		await promote("fc");
		expect((await back(a.set))?.remediation).toContain(
			`Roll back to Set ${fixed.set}`,
		);
	});

	it("still takes exposure to zero when no Set may be restored", async () => {
		const { h, promote, back } = shop();
		await promote("fa", "orders-v2");
		h.verification.verdictByCamp.set(DEV, VerificationVerdict.UNSPECIFIED);
		await promote("fb");
		const { rollbacks } = h.rollouts;
		const before = rollbacks.length;
		expect((await back("" as SetId))?.code).toBe(
			PROMOTION_REASON.rollbackNoPredecessor,
		);
		expect(rollbacks).toHaveLength(before + 1);
	});
});

describe("a contract that is due after a rollback", () => {
	it.each(["rolled back", "replaced after the rollback"])(
		"does not run while its Set is %s",
		async (how) => {
			const { h, trail, promote, back, running } = shop(HOUR);
			const a = await promote("fa");
			await promote("fb", "orders-v2");
			expect(await back(a.set)).toBeUndefined();
			if (how !== "rolled back") await promote("fc");
			h.clock.advance(2 * HOUR);
			await h.service.tick(h.ctx());
			expect(trail.contracts).toBe(0);
			expect((await running()).build).toBe(how === "rolled back" ? "fa" : "fc");
		},
	);

	it("does not run under a restored Set that an equal later Set could stand for", async () => {
		const { h, trail, promote, back } = shop(HOUR);
		const a = await promote("fa");
		await promote("fb", "orders-v2");
		await promote("fa", "", { idempotencyKey: "fa-again" });
		await promote("fc");
		expect(await back(a.set)).toBeUndefined();
		h.clock.advance(2 * HOUR);
		await h.service.tick(h.ctx());
		expect(trail.contracts).toBe(0);
		const reads = vi.spyOn(h.desired, "history");
		await h.service.tick(h.ctx());
		expect(reads).not.toHaveBeenCalled();
	});

	it("runs once when its Set is restored after an equal Set had failed", async () => {
		const { h, trail, promote, running } = shop(HOUR);
		const fails = async (id: string, migration = "") => {
			h.verification.verdictByCamp.set(DEV, VerificationVerdict.FAIL);
			await promote(id, migration);
			h.verification.verdictByCamp.delete(DEV);
		};
		await promote("fa");
		await fails("fb", "orders-v2");
		expect((await running()).build).toBe("fa");
		await promote("fb", "orders-v2", { idempotencyKey: "fb-again" });
		await fails("fc");
		expect((await running()).build).toBe("fb");
		h.clock.advance(2 * HOUR);
		for (let i = 0; i < 2; i += 1) await h.service.tick(h.ctx());
		expect(trail.contracts).toBe(1);
	});

	it("waits for a later rollout, so that its failure can still be undone", async () => {
		const { h, trail, promote, running } = shop(HOUR);
		await promote("fa");
		await promote("fb", "orders-v2");
		await promote("fx");
		h.verification.verdictByCamp.set(DEV, VerificationVerdict.UNSPECIFIED);
		await promote("fc");
		expect((await running()).build).toBe("fc");
		h.clock.advance(2 * HOUR);
		await h.service.tick(h.ctx());
		expect(trail.contracts).toBe(0);
		h.verification.verdictByCamp.set(DEV, VerificationVerdict.FAIL);
		h.clock.advance(HOUR);
		await h.service.tick(h.ctx());
		expect((await running()).build).toBe("fx");
		h.clock.advance(HOUR);
		await h.service.tick(h.ctx());
		expect(trail.contracts).toBe(1);
	});

	it("waits to retry a held contract when a later rollout is unfinished", async () => {
		const { h, trail, promote, running } = shop(HOUR);
		await promote("fa");
		await promote("fb", "orders-v2");
		await promote("fx");
		trail.finishes = false;
		h.clock.advance(2 * HOUR);
		await h.service.tick(h.ctx());
		expect(trail.contracts).toBe(1);
		trail.reading = "not-contracted";
		h.verification.verdictByCamp.set(DEV, VerificationVerdict.UNSPECIFIED);
		await promote("fc");
		expect((await running()).build).toBe("fc");
		trail.finishes = true;
		h.clock.advance(HOUR);
		await h.service.tick(h.ctx());
		expect(trail.contracts).toBe(1);
		h.verification.verdictByCamp.set(DEV, VerificationVerdict.FAIL);
		h.clock.advance(HOUR);
		await h.service.tick(h.ctx());
		expect((await running()).build).toBe("fx");
		h.clock.advance(HOUR);
		await h.service.tick(h.ctx());
		expect(trail.contracts).toBe(2);
	});

	it("waits after one Camp promotes while another can still fail the group", async () => {
		const { h, trail, promote, running } = shop(HOUR);
		h.pipelines.define("shop", [
			pipelineNode("dev", {
				campIds: [DEV, PROD],
				requiredSoakMs: BigInt(HOUR),
			}),
		]);
		await promote("fa");
		await promote("fb", "orders-v2");
		await promote("fx");
		h.verification.verdictByCamp.set(PROD, VerificationVerdict.UNSPECIFIED);
		await promote("fc", "", { targets: [PROD, DEV] });
		expect(h.store.events(CD_EVENTS.EnvPromoted).at(-1)?.data).toMatchObject({
			buildId: "fc",
			targetCampIds: [DEV],
		});
		expect((await h.desired.current(PROD))?.buildId).toBe("fc");
		h.clock.advance(2 * HOUR);
		await h.service.tick(h.ctx());
		expect(trail.contracts).toBe(0);
		h.verification.verdictByCamp.set(PROD, VerificationVerdict.FAIL);
		h.clock.advance(HOUR);
		await h.service.tick(h.ctx());
		expect((await running()).build).toBe("fx");
		h.clock.advance(HOUR);
		await h.service.tick(h.ctx());
		expect(trail.contracts).toBe(1);
	});

	it("runs once after a later build that follows its Set", async () => {
		const { h, trail, promote } = shop(HOUR);
		await promote("fa");
		await promote("fb", "orders-v2");
		await promote("fc");
		h.clock.advance(2 * HOUR);
		for (let i = 0; i < 2; i += 1) await h.service.tick(h.ctx());
		expect(trail.contracts).toBe(1);
	});
});

it.each(["abort", "group restore"])(
	"%s keeps the Set when its predecessor is from before a contract",
	async (action) => {
		const { h, trail, promote, back, running } = shop();
		const a = await promote("fa");
		trail.finishes = false;
		const b = await promote("fb", "orders-v2");
		trail.reading = "not-contracted";
		expect(await back(a.set)).toBeUndefined();
		h.verification.verdictByCamp.set(PROD, VerificationVerdict.UNSPECIFIED);
		const c = await promote("fc", "", { targets: [PROD, DEV] });
		expect((await running()).build).toBe("fc");
		trail.reading = "contracted";
		const id = c.promotionId as Parameters<typeof h.service.get>[0];
		if (action === "abort")
			await h.service.abort?.({ promotionId: id, reason: "bad" }, h.ctx());
		else {
			h.verification.verdictByCamp.set(PROD, VerificationVerdict.FAIL);
			h.build.unusable.add("fc");
			await h.service.tick(h.ctx());
		}
		const refusal = (await h.service.get(id))?.reasons.find(
			({ code }) => code === PROMOTION_REASON.rollbackPastContract,
		);
		expect((await running()).build).toBe("fc");
		expect(refusal?.message).toContain(b.promotionId);
	},
);

describe("a failed promotion that carries the migration of an earlier contract", () => {
	async function failing(reading: TrailsContractState | "offline") {
		const world = shop();
		const { h, trail, promote, back } = world;
		const a = await promote("fa");
		trail.finishes = false;
		const b = await promote("fb", "orders-v2");
		trail.reading = "not-contracted";
		expect(await back(a.set)).toBeUndefined();
		trail.reading = reading;
		h.verification.verdictByCamp.set(DEV, VerificationVerdict.FAIL);
		const retry = await promote("fb2", "orders-v2");
		const id = retry.promotionId as Parameters<typeof h.service.get>[0];
		return { ...world, b, id };
	}

	it("keeps its Set when the earlier contract completed", async () => {
		const { h, b, id, running } = await failing("contracted");
		expect((await running()).build).toBe("fb2");
		const refusal = (await h.service.get(id))?.reasons.find(
			({ code }) => code === PROMOTION_REASON.rollbackPastContract,
		);
		expect(refusal?.message).toContain(b.promotionId);
	});

	it("accepts the next build after it kept its Set with an open rollout Delta", async () => {
		const { h, trail, promote, running, id } = await failing("offline");
		const kept = await running();
		await h.desired.open(
			create(DeltaRecordSchema, {
				deltaId: "delta-rollback-stopped",
				campId: DEV,
				buildId: "fa",
				baseSetId: kept.set,
				intent: "rollback",
			}),
		);
		trail.reading = "contracted";
		h.clock.advance(HOUR);
		await h.service.tick(h.ctx());
		expect((await h.service.get(id))?.state).toBe(PromotionState.FAILED);
		h.verification.verdictByCamp.delete(DEV);
		await promote("fc");
		expect((await running()).build).toBe("fc");
	});

	it("leaves a contract in progress alone when its Set might be from before it", async () => {
		const { h, trail, promote, back, running } = shop();
		await promote("fa");
		trail.finishes = false;
		await promote("fb", "orders-v2");
		const again = await promote("fa", "", { idempotencyKey: "fa-again" });
		await promote("fc");
		trail.reading = "not-contracted";
		expect(await back(again.set)).toBeUndefined();
		const event = h.store.events(CD_EVENTS.EnvPromoteRolledBack)[0];
		if (!event?.meta) throw new Error("rollback metadata missing");
		delete event.meta.rollbackSetId;
		trail.reading = "in-progress";
		trail.finishes = true;
		const { contracts } = trail;
		h.verification.verdictByCamp.set(DEV, VerificationVerdict.FAIL);
		await promote("fd");
		h.clock.advance(HOUR);
		await h.service.tick(h.ctx());
		expect((await running()).build).toBe("fd");
		expect(trail.contracts).toBe(contracts);
	});

	it("finishes a contract that is in progress, then keeps its Set", async () => {
		const { h, trail, b, id, running } = await failing("in-progress");
		const { contracts } = trail;
		trail.finishes = true;
		for (let i = 0; i < 2; i += 1) {
			h.clock.advance(HOUR);
			await h.service.tick(h.ctx());
		}
		expect(trail.contracts).toBe(contracts + 1);
		expect((await running()).build).toBe("fb2");
		const refusal = (await h.service.get(id))?.reasons.find(
			({ code }) => code === PROMOTION_REASON.rollbackPastContract,
		);
		expect(refusal?.message).toContain(b.promotionId);
	});

	it("waits for an unreadable result, then restores", async () => {
		const { h, trail, b, id, running } = await failing("offline");
		const waits = async () =>
			(await h.service.get(id))?.reasons.find(
				({ code }) => code === PROMOTION_REASON.contractUncertain,
			);
		expect((await running()).build).toBe("fb2");
		expect((await waits())?.message).toContain(b.promotionId);
		expect((await waits())?.message).toContain("orders-v2");
		trail.reading = "not-contracted";
		h.clock.advance(HOUR);
		await h.service.tick(h.ctx());
		expect((await running()).build).toBe("fa");
		expect(await waits()).toBeUndefined();
	});
});

it("an abort after a later build took the Camp blames no contract of another promotion", async () => {
	const { h, promote, running } = shop();
	await promote("fa");
	await promote("fb", "orders-v2");
	h.verification.verdictByCamp.set(PROD, VerificationVerdict.UNSPECIFIED);
	const c = await promote("fc", "", { targets: [PROD, DEV] });
	await promote("fd");
	expect((await running()).build).toBe("fd");
	const id = c.promotionId as Parameters<typeof h.service.get>[0];
	await h.service.abort?.({ promotionId: id, reason: "bad" }, h.ctx());
	expect((await running()).build).toBe("fd");
	const codes = (await h.service.get(id))?.reasons.map(({ code }) => code);
	expect(codes).not.toContain(PROMOTION_REASON.rollbackPastContract);
	expect(codes).not.toContain(PROMOTION_REASON.contractUncertain);
});

it("a group that fails after a retry took the Camp reports its own completed contract", async () => {
	const { h, promote, running } = shop();
	await promote("fa");
	h.verification.verdictByCamp.set(PROD, VerificationVerdict.UNSPECIFIED);
	const group = await promote("fb", "orders-v2", { targets: [PROD, DEV] });
	await promote("fb2", "orders-v2");
	h.verification.verdictByCamp.set(PROD, VerificationVerdict.FAIL);
	h.build.unusable.add("fb");
	await h.service.tick(h.ctx());
	expect((await running()).build).toBe("fb2");
	const id = group.promotionId as Parameters<typeof h.service.get>[0];
	const refusal = (await h.service.get(id))?.reasons.find(
		({ code }) => code === PROMOTION_REASON.rollbackPastContract,
	);
	expect(refusal?.message).toContain(group.promotionId);
});

it.each([
	{ after: "a rollback", retry: "" },
	{ after: "a retry that completed", retry: "fb2" },
])(
	"a group that fails after $after reports its own unreadable contract",
	async ({ retry }) => {
		const { h, trail, promote, back, running } = shop(undefined, true);
		const a = await promote("fa");
		trail.finishes = false;
		h.verification.verdictByCamp.set(PROD, VerificationVerdict.UNSPECIFIED);
		const group = await promote("fb", "orders-v2", { targets: [PROD, DEV] });
		trail.reading = "not-contracted";
		expect(await back(a.set)).toBeUndefined();
		trail.readings.set(`orders-v2-${fid("fb")}`, "offline");
		if (retry) {
			trail.finishes = true;
			await promote(retry, "orders-v2");
		}
		h.verification.verdictByCamp.set(PROD, VerificationVerdict.FAIL);
		await h.service.tick(h.ctx());
		expect((await running()).build).toBe(retry || "fa");
		const id = group.promotionId as Parameters<typeof h.service.get>[0];
		const codes = (await h.service.get(id))?.reasons.map(({ code }) => code);
		expect(codes).toContain(PROMOTION_REASON.contractUncertain);
	},
);
