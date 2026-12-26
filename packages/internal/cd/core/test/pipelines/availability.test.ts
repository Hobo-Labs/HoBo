import { create } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import {
	Availability,
	BuildOrigin,
	PromotionState,
	QuorumRecordSchema,
} from "../../src/_generated/cd_pb.js";
import { CD_EVENTS } from "../../src/events.js";
import { quorumThreshold } from "../../src/pipelines/index.js";
import { decisionOf } from "./doubles.js";
import { HOUR, MINUTE, T0 } from "./fakes.js";
import { harness, node, pipeline } from "./harness.js";

async function arranged(availability: Availability, soakMs = 0n) {
	const h = harness();
	await h.source("images");
	const applied = await h.controller.apply(
		pipeline("shop", [
			node("dev", { campIds: ["dev-1"], fromSources: ["images"] }),
			node("staging", {
				campIds: ["staging-1", "staging-2"],
				fromSources: ["images"],
			}),
			node("prod", {
				campIds: ["prod-1"],
				fromNodes: ["dev", "staging"],
				availability,
				requiredSoakMs: soakMs,
			}),
		]),
		h.ctx,
	);
	expect(applied.ok).toBe(true);
	return h;
}

const ids = async (h: ReturnType<typeof harness>, n: string) =>
	(await h.controller.available({ pipeline: "shop", node: n })).map(
		(a) => a.buildId,
	);

describe("available", () => {
	it("roots see builds from their sources, newest first, with the source as via", async () => {
		const h = await arranged(Availability.ONE_OF);
		h.ledger.add("f1", T0 - 2 * HOUR);
		h.ledger.add("f2", T0 - HOUR);
		h.ledger.add("other-source", T0, { sourceName: "charts" });
		h.ledger.add("other-bindle", T0, { bindle: "acme/other" });
		const dev = await h.controller.available({ pipeline: "shop", node: "dev" });
		expect(dev.map((a) => [a.buildId, a.via])).toEqual([
			["f2", ["images"]],
			["f1", ["images"]],
		]);
		expect(dev[0]?.availableAt).toBe(new Date(T0 - HOUR).toISOString());
	});

	it("Kargo parity: ONE_OF needs one qualified upstream; ALL needs every upstream Camp", async () => {
		const one = await arranged(Availability.ONE_OF);
		one.ledger.add("f1", T0 - HOUR);
		expect(await ids(one, "prod")).toEqual([]);
		one.ledger.qualify("f1", "staging-1", "shop", "staging", T0 - 10 * MINUTE);
		expect(
			(await one.controller.available({ pipeline: "shop", node: "prod" }))[0]
				?.via,
		).toEqual(["staging"]);

		const all = await arranged(Availability.ALL);
		all.ledger.add("f1", T0 - HOUR);
		all.ledger.qualify("f1", "staging-1", "shop", "staging", T0 - 10 * MINUTE);
		all.ledger.qualify("f1", "dev-1", "shop", "dev", T0 - 10 * MINUTE);
		expect(await ids(all, "prod")).toEqual([]);
		all.ledger.qualify("f1", "staging-2", "shop", "staging", T0 - 5 * MINUTE);
		const prod = await all.controller.available({
			pipeline: "shop",
			node: "prod",
		});
		expect(prod[0]?.via).toEqual(["dev", "staging"]);
		expect(prod[0]?.availableAt).toBe(new Date(T0 - 5 * MINUTE).toISOString());
	});

	it("I16: a qualification in another pipeline or node never counts", async () => {
		const h = await arranged(Availability.ONE_OF);
		h.ledger.add("f1", T0 - HOUR);
		h.ledger.qualify(
			"f1",
			"staging-1",
			"other-pipeline",
			"staging",
			T0 - MINUTE,
		);
		h.ledger.qualify("f1", "prod-1", "shop", "prod", T0 - MINUTE);
		expect(await ids(h, "prod")).toEqual([]);
	});

	it("Kargo parity: soak not yet elapsed withholds availability, measured from the upstream env.Promoted time", async () => {
		const h = await arranged(Availability.ONE_OF, BigInt(HOUR));
		h.ledger.add("f1", T0 - 3 * HOUR);
		h.c.set(T0 - 30 * MINUTE);
		await h.promoted("f1", ["staging-1"], "shop", "staging");
		h.c.set(T0);
		h.ledger.qualify("f1", "staging-1", "shop", "staging", T0 - 20 * MINUTE);
		expect(await ids(h, "prod")).toEqual([]);
		h.c.set(T0 + 30 * MINUTE);
		const prod = await h.controller.available({
			pipeline: "shop",
			node: "prod",
		});
		expect(prod.map((a) => a.buildId)).toEqual(["f1"]);
		expect(prod[0]?.availableAt).toBe(new Date(T0 + 30 * MINUTE).toISOString());
	});

	it("withdraws a Camp's qualification when its promotion fails afterwards", async () => {
		const h = await arranged(Availability.ONE_OF);
		h.ledger.add("f1", T0 - HOUR);
		h.ledger.qualify("f1", "staging-1", "shop", "staging", T0);
		await h.promoted("f1", ["staging-1"], "shop", "staging");
		expect(await ids(h, "prod")).toEqual(["f1"]);
		h.c.set(T0 + MINUTE);
		await h.promoted(
			"f1",
			["staging-1"],
			"shop",
			"staging",
			PromotionState.FAILED,
		);
		expect(await ids(h, "prod")).toEqual([]);
		h.ledger.qualify("f1", "staging-1", "shop", "staging", T0 + HOUR);
		h.c.set(T0 + HOUR);
		expect(await ids(h, "prod")).toEqual(["f1"]);
	});

	it("lists a soaking candidate with its remaining time apart from an exempted one", async () => {
		const h = await arranged(Availability.ONE_OF, BigInt(HOUR));
		for (const id of ["soaking", "exempt", "unproven"])
			h.ledger.add(id, T0 - 3 * HOUR);
		h.c.set(T0 - 30 * MINUTE);
		await h.promoted("soaking", ["staging-1"], "shop", "staging");
		h.c.set(T0);
		h.ledger.qualify("soaking", "staging-1", "shop", "staging", T0);
		h.ledger.approveFor("exempt", "prod-1", T0 + HOUR);
		h.ledger.approveFor("unproven", "prod-1", T0 - 1);
		const read = async () =>
			(
				await h.controller.candidates?.({ pipeline: "shop", node: "prod" })
			)?.map((item) => ({
				buildId: item.buildId,
				lineage: item.lineage,
				remainingSoakMs: item.remainingSoakMs,
				exemptions: item.exemptions.map(({ campId }) => campId),
			}));
		const exempt = {
			buildId: "exempt",
			lineage: "none",
			remainingSoakMs: 0,
			exemptions: ["prod-1"],
		};
		const soaking = { buildId: "soaking", exemptions: [] };
		const listed = await read();
		expect(listed).toHaveLength(2);
		expect(listed).toEqual(
			expect.arrayContaining([
				exempt,
				{ ...soaking, lineage: "soaking", remainingSoakMs: 30 * MINUTE },
			]),
		);
		h.c.set(T0 + 30 * MINUTE);
		expect(await read()).toEqual(
			expect.arrayContaining([
				exempt,
				{ ...soaking, lineage: "ready", remainingSoakMs: 0 },
			]),
		);
		expect(
			await h.controller.candidates?.({ pipeline: "shop", node: "nope" }),
		).toEqual([]);
	});

	it("counts only continuous time spent running each build across restarts", async () => {
		const h = await arranged(Availability.ONE_OF, BigInt(HOUR));
		for (const id of ["a", "b"]) h.ledger.add(id, T0 - MINUTE);
		const enter = async (id: string, minute: number) => {
			h.c.set(T0 + minute * MINUTE);
			h.ledger.qualify(id, "dev-1", "shop", "dev", h.c.now());
			await h.promoted(id, ["dev-1"], "shop", "dev");
		};
		await enter("a", 0);
		await enter("b", 10);
		h.c.set(T0 + HOUR);
		expect(await ids(h, "prod")).toEqual([]);
		await enter("a", 70);
		h.c.set(T0 + 120 * MINUTE);
		expect(await ids(h, "prod")).toEqual(["b"]);
		h.c.set(T0 + 130 * MINUTE);
		const replay = await h
			.build()
			.available({ pipeline: "shop", node: "prod" });
		expect(replay.map((x) => x.buildId).sort()).toEqual(["a", "b"]);
	});
	it("an approval bypasses only its Camp and only until expiry (expired approval: refused)", async () => {
		const h = await arranged(Availability.ONE_OF);
		h.ledger.add("hotfix", T0 - HOUR);
		h.ledger.approveFor("hotfix", "prod-1", T0 + HOUR);
		h.ledger.approveFor("hotfix", "staging-1", T0 + HOUR);
		const prod = await h.controller.available({
			pipeline: "shop",
			node: "prod",
		});
		expect(prod.map((a) => [a.buildId, a.via])).toEqual([
			["hotfix", ["approval"]],
		]);
		h.c.set(T0 + HOUR);
		expect(await ids(h, "prod")).toEqual([]);
	});

	it("I13: yanked or retired builds are never available", async () => {
		const h = await arranged(Availability.ONE_OF);
		h.ledger.add("f1", T0 - HOUR);
		h.ledger.qualify("f1", "dev-1", "shop", "dev", T0 - MINUTE);
		h.ledger.unusable.add("f1");
		expect(await ids(h, "dev")).toEqual([]);
		expect(await ids(h, "prod")).toEqual([]);
	});

	it("matches pushed builds through origin pseudo-sources only", async () => {
		const h = harness();
		await h.controller.apply(
			pipeline("shop", [
				node("dev", { campIds: ["dev-1"], fromSources: ["origin:manifest"] }),
			]),
			h.ctx,
		);
		h.ledger.add("pushed", T0, {
			origin: BuildOrigin.MANIFEST,
			sourceName: "",
		});
		h.ledger.add("pulled", T0, { origin: BuildOrigin.SOURCE_DISCOVERY });
		expect(await ids(h, "dev")).toEqual(["pushed"]);
	});

	it("is empty for an unknown pipeline or node", async () => {
		const h = await arranged(Availability.ONE_OF);
		expect(
			await h.controller.available({ pipeline: "nope", node: "dev" }),
		).toEqual([]);
		expect(
			await h.controller.available({ pipeline: "shop", node: "nope" }),
		).toEqual([]);
	});

	it("I8: a controller rebuilt from the same journal answers identically", async () => {
		const h = await arranged(Availability.ONE_OF);
		h.ledger.add("f1", T0 - HOUR);
		h.ledger.qualify("f1", "dev-1", "shop", "dev", T0 - MINUTE);
		const live = await h.controller.available({
			pipeline: "shop",
			node: "prod",
		});
		const replayed = await h
			.build()
			.available({ pipeline: "shop", node: "prod" });
		expect(replayed).toEqual(live);
	});
});

describe("available: placed upstream (AVAILABILITY_QUORUM)", () => {
	const fleet = Array.from(
		{ length: 400 },
		(_, i) => `fleet-${String(i).padStart(3, "0")}`,
	);

	async function placed(mandatory: readonly string[]) {
		const h = harness();
		await h.source("images");
		h.placement.add("fleet", ["pilot"]);
		const applied = await h.controller.apply(
			pipeline("shop", [
				node("fleet", {
					placement: "fleet",
					fromSources: ["images"],
					fanout: { mandatoryGroups: mandatory.length > 0 ? ["pilot"] : [] },
				}),
				node("prod", { campIds: ["prod-1"], fromNodes: ["fleet"] }),
			]),
			h.ctx,
		);
		expect(applied.ok).toBe(true);
		h.ledger.add("f1", T0 - 2 * HOUR);
		h.fanout.setQualified("shop", "fleet", decisionOf(fleet, mandatory), []);
		return h;
	}

	it("quorum threshold is 95% of the decision by default", () => {
		expect(quorumThreshold(undefined, 400)).toBe(380);
		expect(
			quorumThreshold(create(QuorumRecordSchema, { minQualified: 390 }), 400),
		).toBe(390);
		expect(
			quorumThreshold(
				create(QuorumRecordSchema, { minQualifiedPercent: 50 }),
				3,
			),
		).toBe(2);
		expect(quorumThreshold(undefined, 0)).toBe(1);
	});

	it("quorum 95% qualifies with 3 of 400 deferred", async () => {
		const h = await placed([]);
		for (const id of fleet.slice(3))
			h.ledger.qualify("f1", id, "shop", "fleet", T0 - HOUR);
		const prod = await h.controller.available({
			pipeline: "shop",
			node: "prod",
		});
		expect(prod.map((a) => [a.buildId, a.via])).toEqual([["f1", ["fleet"]]]);
	});

	it("does not qualify below quorum", async () => {
		const h = await placed([]);
		for (const id of fleet.slice(21))
			h.ledger.qualify("f1", id, "shop", "fleet", T0 - HOUR);
		expect(await ids(h, "prod")).toEqual([]);
	});

	it("a failed mandatory group blocks availability", async () => {
		const pilot = fleet.slice(0, 5);
		const h = await placed(pilot);
		for (const id of fleet.slice(1))
			h.ledger.qualify("f1", id, "shop", "fleet", T0 - HOUR);
		expect(await ids(h, "prod")).toEqual([]);
		h.ledger.qualify("f1", fleet[0] ?? "", "shop", "fleet", T0 - HOUR);
		expect(await ids(h, "prod")).toEqual(["f1"]);
	});

	it("no recorded decision means nothing is available downstream (fail closed)", async () => {
		const h = await placed([]);
		h.fanout.qualifiedBy.clear();
		for (const id of fleet)
			h.ledger.qualify("f1", id, "shop", "fleet", T0 - HOUR);
		expect(await ids(h, "prod")).toEqual([]);
		expect(h.store.events(CD_EVENTS.PipelineBuildAvailable)).toHaveLength(0);
	});
});
