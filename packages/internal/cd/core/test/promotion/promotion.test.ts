import { describe, expect, it, vi } from "vitest";
import {
	ChangeKind,
	HookKind,
	HookPoint,
	PromotionState,
	RolloutStrategy,
	SetOrigin,
	VerificationVerdict,
} from "../../src/_generated/cd_pb.js";
import {
	CD_EVENTS,
	CD_STREAMS,
	LINEAGE_UNSATISFIED,
	WINDOW_CLOSED,
} from "../../src/events.js";
import type { SuiteTarget, VerificationId } from "../../src/ports.js";
import {
	type PlacedCamps,
	PROMOTION_METRIC,
	PROMOTION_REASON,
	STEP,
} from "../../src/promotion/index.js";
import { pipelineNode, resolvedFor } from "./doubles.js";
import { harness } from "./harness.js";
import { AGENT, APPROVER, camp, fid, HOUR, MINUTE, pid } from "./store.js";

function withPipeline(h: ReturnType<typeof harness>) {
	h.pipelines.define("shop", [
		pipelineNode("staging", { campIds: ["staging-1", "staging-2"] }),
		pipelineNode("prod", {
			campIds: ["prod-1", "prod-2"],
			fromNodes: ["staging"],
		}),
	]);
}

describe("promotion saga (WP6)", () => {
	it("refuses missing canary checks and traffic before admitting a release", async () => {
		const h = harness({
			traffic: {
				async offerings() {
					return [];
				},
			},
		});
		h.build.add("f1");
		h.pipelines.makeAvailable("shop", "prod", "f1");
		for (const [index, fields] of [
			{ strategy: RolloutStrategy.CANARY },
			{
				strategy: RolloutStrategy.CANARY,
				verification: {
					probes: [
						{
							name: "probe",
							urlRef: "https://example.com",
							intervalMs: 60000n,
						},
					],
				},
			},
		].entries()) {
			h.pipelines.define("shop", [
				pipelineNode("prod", { campIds: ["prod-1"], ...fields }),
			]);
			const result = await h.service.promote(
				{
					pipeline: "shop",
					node: "prod",
					buildId: fid("f1"),
					targets: [camp("prod-1")],
					idempotencyKey: String(index),
				},
				h.ctx(),
			);
			expect(!result.ok && result.reasons[0]?.code).toBe(
				index === 1
					? "progressive-unsupported"
					: PROMOTION_REASON.verificationFailed,
			);
		}
		expect(h.resolver.calls).toHaveLength(0);
		expect(h.store.events(CD_EVENTS.EnvPromoteRequested)).toHaveLength(0);
	});
	it.each([
		["verification suite", { verification: { suites: [{ suite: "smoke" }] } }],
		[
			"SUITE hook",
			{
				hooks: [
					{
						kind: HookKind.SUITE,
						point: HookPoint.AFTER_CONVERGED,
						ref: "smoke",
					},
				],
			},
		],
	])(
		"asks the host about a named %s on every target before any write",
		async (_kind, fields) => {
			const h = harness();
			h.build.add("f1");
			h.pipelines.makeAvailable("shop", "prod", "f1");
			h.pipelines.define("shop", [
				pipelineNode("prod", { campIds: ["prod-1", "prod-2"], ...fields }),
			]);
			const promote = () =>
				h.service.promote(
					{
						pipeline: "shop",
						node: "prod",
						buildId: fid("f1"),
						targets: [camp("prod-1"), camp("prod-2")],
						idempotencyKey: "suite-support",
					},
					h.ctx(),
				);
			h.suites.supported = (target: SuiteTarget) => target.campId !== "prod-2";
			const refused = await promote();
			expect(!refused.ok && refused.reasons[0]).toMatchObject({
				code: PROMOTION_REASON.suiteUnsupported,
				subject: "smoke",
			});
			h.suites.supported = () => {
				throw new Error("suite host unreachable");
			};
			await expect(promote()).rejects.toThrow("suite host unreachable");
			expect(h.suites.queried).toEqual([
				{ suite: "smoke", campId: "prod-1" },
				{ suite: "smoke", campId: "prod-2" },
				{ suite: "smoke", campId: "prod-1" },
			]);
			expect(h.suites.runs).toEqual([]);
			expect(h.resolver.calls).toHaveLength(0);
			expect(h.store.events(CD_EVENTS.EnvPromoteRequested)).toHaveLength(0);

			h.suites.supported = () => true;
			expect((await promote()).ok).toBe(true);
			expect(h.store.events(CD_EVENTS.EnvPromoteRequested)).toHaveLength(1);
		},
	);
	it("restricts a lineage exemption to its approved Camp", async () => {
		const h = harness();
		withPipeline(h);
		h.build.add("f1");
		h.pipelines.makeAvailable("shop", "prod", "f1");
		const available = h.pipelines.available.bind(h.pipelines);
		h.pipelines.available = async (input) =>
			(await available(input)).map((item) => ({ ...item, via: ["approval"] }));
		const result = await h.service.promote(
			{
				pipeline: "shop",
				node: "prod",
				buildId: fid("f1"),
				targets: [camp("prod-2")],
				idempotencyKey: "other-camp",
			},
			h.ctx(),
		);
		expect(!result.ok && result.reasons[0]?.code).toBe(LINEAGE_UNSATISFIED);
	});

	it("persists the requested up mode, passes it to resolution, and rejects reuse with another mode", async () => {
		const h = harness();
		h.build.add("f1");
		const request = {
			buildId: fid("f1"),
			targets: [camp("dev-1")],
			idempotencyKey: "up-mode",
			intent: "up" as const,
			deploymentMode: "incremental" as const,
		};
		const result = await h.service.promote(request, h.ctx());
		if (!result.ok) throw new Error("expected up promotion");
		expect(h.resolver.calls[0]?.deploymentMode).toBe("incremental");
		expect(
			(await h.restart().get(pid(result.value.promotionId)))?.deploymentMode,
		).toBe("incremental");
		const reused = await h.service.promote(
			{ ...request, deploymentMode: "complete" },
			h.ctx(),
		);
		expect(reused.ok).toBe(false);
		if (!reused.ok)
			expect(reused.reasons[0]?.code).toBe(PROMOTION_REASON.idempotencyReused);
	});
	it("advances a driver-only promotion only through its owning tick", async () => {
		const h = harness();
		h.build.add("f1");
		h.build.add("f2");
		const request = (buildId: string, key: string) => ({
			buildId: fid(buildId),
			targets: [camp("dev-1")],
			idempotencyKey: key,
			driverOnly: true,
		});
		const first = await h.service.promote(request("f1", "first"), h.ctx());
		const second = await h.service.promote(request("f2", "second"), h.ctx());
		expect(first.ok && second.ok).toBe(true);
		if (!first.ok || !second.ok) return;
		expect(first.value.state).not.toBe(PromotionState.PROMOTED);
		expect(second.value.state).not.toBe(PromotionState.PROMOTED);
		const ordinary = await h.service.promote(
			{ ...request("f2", "second"), driverOnly: false },
			h.ctx(),
		);
		expect(ordinary.ok).toBe(false);
		if (!ordinary.ok)
			expect(ordinary.reasons[0]?.code).toBe(
				PROMOTION_REASON.idempotencyReused,
			);
		const other = h.restart();
		await other.tick(h.ctx());
		expect(await other.get(second.value.promotionId)).toEqual(second.value);
		await other.tick(h.ctx(), {
			promotionId: second.value.promotionId,
			allowDriverOnly: false,
		});
		expect(await other.get(second.value.promotionId)).toEqual(second.value);
		await other.tick(h.ctx(), {
			promotionId: second.value.promotionId,
			allowDriverOnly: true,
		});
		expect((await other.get(second.value.promotionId))?.state).toBe(
			PromotionState.PROMOTED,
		);
		expect((await other.get(first.value.promotionId))?.state).not.toBe(
			PromotionState.PROMOTED,
		);
	});

	it("I1 across two providers: the same build reaches both Camps unrebuilt and the infrastructure diff is shown", async () => {
		const h = harness();
		withPipeline(h);
		h.build.add("f1");
		h.pipelines.makeAvailable("shop", "prod", "f1");
		h.resolver.providers.set("prod-1", "alpha");
		h.resolver.providers.set("prod-2", "beta");
		h.desired.seed("staging-1", "f1", resolvedFor("staging-1", "alpha", "f1"));
		const result = await h.service.promote(
			{
				buildId: fid("f1"),
				targets: [camp("prod-1"), camp("prod-2")],
				idempotencyKey: "k1",
				pipeline: "shop",
				node: "prod",
				sourceCampId: camp("staging-1"),
			},
			h.ctx(),
		);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.state).toBe(PromotionState.PROMOTED);
		const a = await h.desired.current(camp("prod-1"));
		const b = await h.desired.current(camp("prod-2"));
		expect(a?.buildId).toBe("f1");
		expect(b?.buildId).toBe("f1");
		if (!a || !b) throw new Error("expected both Camps to hold a Set");
		const ra = await h.desired.resolved(a);
		const rb = await h.desired.resolved(b);
		expect(ra.plan.objective).toBe(rb.plan.objective);
		expect(ra.matches.map((m) => m.providerId)).toEqual(["alpha", "alpha"]);
		expect(rb.matches.map((m) => m.providerId)).toEqual(["beta", "beta"]);
		const deltas = [...h.desired.deltas.values()].map((d) => d.delta);
		const d1 = deltas.find((d) => d.campId === "prod-1");
		const d2 = deltas.find((d) => d.campId === "prod-2");
		expect(d1?.infrastructureDiff).toEqual([]);
		expect(
			d2?.infrastructureDiff.map((c) => [c.resource, c.kind, c.provider]),
		).toEqual([
			["db", ChangeKind.UPDATE, "beta"],
			["web", ChangeKind.UPDATE, "beta"],
		]);
	});

	it("the diff is exact: changes against the base Set name each resource, kind and hash", async () => {
		const h = harness();
		h.build.add("f1");
		h.build.add("f2");
		const base = h.desired.seed(
			"dev-1",
			"f1",
			resolvedFor("dev-1", "alpha", "f1"),
		);
		const baseResolved = await h.desired.resolved(base);
		const result = await h.service.promote(
			{ buildId: fid("f2"), targets: [camp("dev-1")], idempotencyKey: "k" },
			h.ctx(),
		);
		expect(result.ok).toBe(true);
		const delta = [...h.desired.deltas.values()][0]?.delta;
		const after = resolvedFor("dev-1", "alpha", "f2");
		expect(delta?.baseSetId).toBe(base.setId);
		expect(
			delta?.changes.map((c) => ({
				resource: c.resource,
				kind: c.kind,
				provider: c.provider,
				before: c.beforeHash !== "",
				after: c.afterHash !== "",
			})),
		).toEqual([
			{
				resource: "web",
				kind: ChangeKind.UPDATE,
				provider: "alpha",
				before: true,
				after: true,
			},
		]);
		expect(delta?.changes[0]?.beforeHash).not.toBe(
			delta?.changes[0]?.afterHash,
		);
		expect(baseResolved.contentHash).not.toBe(after.contentHash);
	});

	it("a duplicate idempotency key creates one promotion (§10: same promotion requested twice)", async () => {
		const h = harness();
		h.build.add("f1");
		const first = await h.service.promote(
			{
				buildId: fid("f1"),
				targets: [camp("dev-1")],
				idempotencyKey: "same",
			},
			h.ctx(),
		);
		const second = await h.service.promote(
			{
				buildId: fid("f1"),
				targets: [camp("dev-1")],
				idempotencyKey: "same",
			},
			h.ctx(),
		);
		expect(first.ok && second.ok).toBe(true);
		if (!first.ok || !second.ok) return;
		expect(second.value.promotionId).toBe(first.value.promotionId);
		expect(h.store.events(CD_EVENTS.EnvPromoteRequested)).toHaveLength(1);
		expect(h.desired.applied).toHaveLength(1);
		const reused = await h.service.promote(
			{
				buildId: fid("f1"),
				targets: [camp("dev-2")],
				idempotencyKey: "same",
			},
			h.ctx(),
		);
		expect(reused.ok).toBe(false);
		if (!reused.ok)
			expect(reused.reasons[0]?.code).toBe(PROMOTION_REASON.idempotencyReused);
	});

	it("persists request mode and rejects reusing a key with a different mode", async () => {
		const h = harness();
		h.build.add("f1");
		const input = {
			buildId: fid("f1"),
			targets: [camp("dev-1")],
			idempotencyKey: "mode-key",
			requestMode: "automatic" as const,
		};
		expect((await h.service.promote(input, h.ctx())).ok).toBe(true);
		expect(
			h.store.events(CD_EVENTS.EnvPromoteRequested)[0]?.meta
				?.promotionRequestMode,
		).toBe("automatic");
		expect((await h.restart().promote(input, h.ctx())).ok).toBe(true);
		const reused = await h
			.restart()
			.promote({ ...input, requestMode: "manual" }, h.ctx());
		expect(reused.ok).toBe(false);
		if (!reused.ok)
			expect(reused.reasons[0]?.code).toBe(PROMOTION_REASON.idempotencyReused);
	});

	it("unqualified builds are refused at prod (§10: lineage)", async () => {
		const h = harness();
		withPipeline(h);
		h.build.add("f1");
		const result = await h.service.promote(
			{
				buildId: fid("f1"),
				targets: [camp("prod-1")],
				idempotencyKey: "k",
				pipeline: "shop",
				node: "prod",
			},
			h.ctx(),
		);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.reasons[0]?.code).toBe(LINEAGE_UNSATISFIED);
			expect(result.reasons[0]?.remediation).toMatch(/hotfix approval/);
		}
		expect(h.store.events(CD_EVENTS.EnvPromoteRequested)).toHaveLength(0);
		const bypass = await h.service.promote(
			{ buildId: fid("f1"), targets: [camp("prod-1")], idempotencyKey: "k2" },
			h.ctx(),
		);
		expect(bypass.ok).toBe(false);
		if (!bypass.ok) expect(bypass.reasons[0]?.code).toBe(LINEAGE_UNSATISFIED);
		h.build.bypassFor("f1", "prod-1", h.clock.now() + HOUR);
		const hotfix = await h.service.promote(
			{
				buildId: fid("f1"),
				targets: [camp("prod-1")],
				idempotencyKey: "k3",
				pipeline: "shop",
				node: "prod",
			},
			h.ctx(),
		);
		expect(hotfix.ok).toBe(true);
	});

	it("refuses targets outside the named node", async () => {
		const h = harness();
		withPipeline(h);
		h.build.add("f1");
		h.pipelines.makeAvailable("shop", "staging", "f1");
		const result = await h.service.promote(
			{
				buildId: fid("f1"),
				targets: [camp("prod-1")],
				idempotencyKey: "k",
				pipeline: "shop",
				node: "staging",
			},
			h.ctx(),
		);
		expect(result.ok).toBe(false);
		if (!result.ok)
			expect(result.reasons[0]?.code).toBe(PROMOTION_REASON.targetOutsideNode);
	});

	it("supersession keeps only the newest (§10: two Builds queued for one Camp)", async () => {
		const h = harness();
		h.build.add("f1");
		h.build.add("f2");
		h.build.add("f3");
		h.gate.effect = "require-approval";
		const p1 = await h.service.promote(
			{ buildId: fid("f1"), targets: [camp("dev-1")], idempotencyKey: "a" },
			h.ctx(),
		);
		const p2 = await h.service.promote(
			{ buildId: fid("f2"), targets: [camp("dev-1")], idempotencyKey: "b" },
			h.ctx(),
		);
		const p3 = await h.service.promote(
			{ buildId: fid("f3"), targets: [camp("dev-1")], idempotencyKey: "c" },
			h.ctx(),
		);
		expect(p1.ok && p2.ok && p3.ok).toBe(true);
		if (!p1.ok || !p2.ok || !p3.ok) return;
		await h.service.tick(h.ctx());
		expect((await h.service.get(pid(p1.value.promotionId)))?.state).toBe(
			PromotionState.SUPERSEDED,
		);
		expect((await h.service.get(pid(p2.value.promotionId)))?.state).toBe(
			PromotionState.SUPERSEDED,
		);
		expect((await h.service.get(pid(p3.value.promotionId)))?.state).toBe(
			PromotionState.AWAITING_APPROVAL,
		);
		expect(h.store.events(CD_EVENTS.EnvPromoteSuperseded)).toHaveLength(2);
		const approved = await h.service.approve(
			pid(p3.value.promotionId),
			h.ctx(APPROVER),
		);
		expect(approved.ok && approved.value.state).toBe(PromotionState.PROMOTED);
		expect((await h.desired.current(camp("dev-1")))?.buildId).toBe("f3");
		expect(h.telemetry.named(PROMOTION_METRIC.superseded)).toHaveLength(2);
	});

	it("a promotion that holds a Camp (applied) is never superseded; the newer one waits", async () => {
		const h = harness();
		h.build.add("f1");
		h.build.add("f2");
		h.verification.pending = true;
		const p1 = await h.service.promote(
			{ buildId: fid("f1"), targets: [camp("dev-1")], idempotencyKey: "a" },
			h.ctx(),
		);
		const p2 = await h.service.promote(
			{ buildId: fid("f2"), targets: [camp("dev-1")], idempotencyKey: "b" },
			h.ctx(),
		);
		if (!p1.ok || !p2.ok) throw new Error("expected both requests");
		expect((await h.service.get(pid(p1.value.promotionId)))?.state).toBe(
			PromotionState.VERIFYING,
		);
		expect((await h.service.get(pid(p2.value.promotionId)))?.state).toBe(
			PromotionState.QUEUED,
		);
		h.verification.pending = false;
		await h.service.tick(h.ctx());
		await h.service.tick(h.ctx());
		expect((await h.service.get(pid(p1.value.promotionId)))?.state).toBe(
			PromotionState.PROMOTED,
		);
		expect((await h.service.get(pid(p2.value.promotionId)))?.state).toBe(
			PromotionState.PROMOTED,
		);
		expect((await h.desired.current(camp("dev-1")))?.buildId).toBe("f2");
	});

	it("verification FAIL on a Camp's first Set compensates without rollback-no-predecessor", async () => {
		const h = harness();
		h.build.add("f1");
		h.verification.verdict = VerificationVerdict.FAIL;
		const result = await h.service.promote(
			{
				buildId: fid("f1"),
				targets: [camp("dev-1")],
				idempotencyKey: "first",
			},
			h.ctx(),
		);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		const record = await h.service.get(pid(result.value.promotionId));
		expect(record?.state).toBe(PromotionState.FAILED);
		const codes = record?.reasons.map((r) => r.code) ?? [];
		expect(codes).toContain(PROMOTION_REASON.verificationFailed);
		expect(codes).not.toContain(PROMOTION_REASON.rollbackNoPredecessor);
	});

	it("a group failure compensates: applied members roll back to their predecessors", async () => {
		const h = harness();
		h.build.add("f0");
		h.build.add("f1");
		h.desired.seed("dev-1", "f0", resolvedFor("dev-1", "alpha", "f0"));
		h.desired.seed("dev-2", "f0", resolvedFor("dev-2", "alpha", "f0"));
		h.verification.verdictByCamp.set("dev-2", VerificationVerdict.FAIL);
		const result = await h.service.promote(
			{
				buildId: fid("f1"),
				targets: [camp("dev-1"), camp("dev-2")],
				idempotencyKey: "g",
			},
			h.ctx(),
		);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		const record = await h.service.get(pid(result.value.promotionId));
		expect(record?.state).toBe(PromotionState.FAILED);
		expect((await h.desired.current(camp("dev-1")))?.buildId).toBe("f0");
		expect((await h.desired.current(camp("dev-2")))?.buildId).toBe("f0");
		expect((await h.desired.current(camp("dev-1")))?.origin).toBe(
			SetOrigin.ROLLBACK,
		);
		expect(h.rollouts.rollbacks).toHaveLength(2);
		expect(record?.reasons.map((r) => r.code)).toEqual(
			expect.arrayContaining([
				PROMOTION_REASON.verificationFailed,
				PROMOTION_REASON.compensated,
			]),
		);
		expect(h.store.events("saga.Compensated")).toHaveLength(1);
		expect(h.gate.calls.filter((c) => c.intent === "rollback")).toHaveLength(2);
	});

	it("verification FAIL never qualifies and restores the predecessor (I5, D12)", async () => {
		const h = harness();
		withPipeline(h);
		h.build.add("f0");
		h.build.add("f1");
		h.desired.seed("staging-1", "f0", resolvedFor("staging-1", "alpha", "f0"));
		h.pipelines.makeAvailable("shop", "staging", "f1");
		h.verification.verdict = VerificationVerdict.INCONCLUSIVE;
		const result = await h.service.promote(
			{
				buildId: fid("f1"),
				targets: [camp("staging-1")],
				idempotencyKey: "v",
				pipeline: "shop",
				node: "staging",
			},
			h.ctx(),
		);
		expect(result.ok && result.value.state).toBe(PromotionState.FAILED);
		expect(h.build.qualifiedList).toHaveLength(0);
		expect((await h.desired.current(camp("staging-1")))?.buildId).toBe("f0");
	});

	it("records an authorized denial without applying the proposal, including after replay", async () => {
		const h = harness();
		h.build.add("f1");
		const proposed = await h.service.promote(
			{
				buildId: fid("f1"),
				targets: [camp("dev-1")],
				idempotencyKey: "deny",
			},
			h.ctx(AGENT),
		);
		if (!proposed.ok) throw new Error("expected proposal");
		const id = pid(proposed.value.promotionId);
		expect((await h.service.reject?.(id, "stop", h.ctx(AGENT)))?.ok).toBe(
			false,
		);
		const result = await h
			.restart()
			.reject?.(id, "failed smoke check", h.ctx(APPROVER));
		expect(result?.ok && result.value.state).toBe(PromotionState.REJECTED);
		expect((await h.restart().approve(id, h.ctx(APPROVER))).ok).toBe(false);
		expect(h.desired.applied).toHaveLength(0);
	});
	describe("abort", () => {
		const verifying = async (
			h: ReturnType<typeof harness>,
			camps: readonly string[] = ["staging-1", "staging-2"],
		) => {
			withPipeline(h);
			h.build.add("f0");
			h.build.add("f1");
			for (const id of camps)
				h.desired.seed(id, "f0", resolvedFor(id, "alpha", "f0"));
			h.pipelines.makeAvailable("shop", "staging", "f1");
			h.verification.pending = true;
			const started = await h.service.promote(
				{
					buildId: fid("f1"),
					targets: camps.map(camp),
					idempotencyKey: "bad",
					pipeline: "shop",
					node: "staging",
				},
				h.ctx(),
			);
			if (!started.ok) throw new Error("expected the promotion to start");
			expect(started.value.state).toBe(PromotionState.VERIFYING);
			return pid(started.value.promotionId);
		};

		it("restores every Camp, keeps the reason and answers a repeat from the record", async () => {
			const h = harness();
			const promotionId = await verifying(h);
			const aborted = await h.service.abort?.(
				{ promotionId, reason: "error rate doubled" },
				h.ctx(),
			);
			expect(aborted?.ok && aborted.value.state).toBe(PromotionState.FAILED);
			expect(aborted?.ok && aborted.value.reasons).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						code: PROMOTION_REASON.aborted,
						message: expect.stringMatching(
							/^aborted by .+: error rate doubled$/u,
						),
					}),
				]),
			);
			for (const id of ["staging-1", "staging-2"])
				expect((await h.desired.current(camp(id)))?.buildId).toBe("f0");
			expect(h.build.qualifiedList).toHaveLength(0);
			const recorded = h.store.all.length;
			const repeated = await h
				.restart()
				.abort?.({ promotionId, reason: "asked twice" }, h.ctx());
			expect(repeated).toEqual(aborted);
			expect(h.store.all.length).toBe(recorded);
		});

		it("finishes restoring after the host stops between the request and the restore", async () => {
			const h = harness();
			const promotionId = await verifying(h);
			const rollback = vi
				.spyOn(h.rollouts, "rollback")
				.mockRejectedValueOnce(new Error("host stopped"));
			const aborted = await h.service.abort?.(
				{ promotionId, reason: "bad release" },
				h.ctx(),
			);
			expect(aborted?.ok && aborted.value.reasons[0]?.code).toBe(
				PROMOTION_REASON.aborted,
			);
			expect(aborted?.ok && aborted.value.state).toBe(PromotionState.VERIFYING);
			expect(rollback).toHaveBeenCalledOnce();
			expect((await h.desired.current(camp("staging-2")))?.buildId).toBe("f1");
			rollback.mockRestore();
			h.clock.advance(HOUR);
			await h.restart().tick(h.ctx());
			expect((await h.restart().get(promotionId))?.state).toBe(
				PromotionState.FAILED,
			);
			for (const id of ["staging-1", "staging-2"])
				expect((await h.desired.current(camp(id)))?.buildId).toBe("f0");
		});

		it("keeps a PASS that arrives after the abort from qualifying the build", async () => {
			const h = harness();
			const promotionId = await verifying(h, ["staging-1"]);
			h.verification.pending = false;
			const passed = await h.verification.get("verif-1" as VerificationId);
			const reading = Promise.withResolvers<void>();
			const answer = Promise.withResolvers<typeof passed>();
			vi.spyOn(h.verification, "get").mockImplementation(() => {
				reading.resolve();
				return answer.promise;
			});
			const ticking = h.service.tick(h.ctx());
			await reading.promise;
			const aborted = await h.service.abort?.(
				{ promotionId, reason: "bad release" },
				h.ctx(),
			);
			expect(aborted?.ok).toBe(true);
			answer.resolve(passed);
			await ticking;
			expect(h.build.qualifiedList).toHaveLength(0);
			expect((await h.desired.current(camp("staging-1")))?.buildId).toBe("f0");
		});

		it("stops a step that holds the Camp and leaves the restore to it", async () => {
			const h = harness();
			h.build.add("f0");
			h.build.add("f1");
			h.desired.seed("dev-1", "f0", resolvedFor("dev-1", "alpha", "f0"));
			const running = Promise.withResolvers<void>();
			const reached = Promise.withResolvers<void>();
			const run = h.rollouts.run.bind(h.rollouts);
			vi.spyOn(h.rollouts, "run").mockImplementation(async (plan) => {
				reached.resolve();
				await running.promise;
				return run(plan);
			});
			const promoting = h.service.promote(
				{ buildId: fid("f1"), targets: [camp("dev-1")], idempotencyKey: "p" },
				h.ctx(),
			);
			await reached.promise;
			const promotionId = pid((await h.service.list())[0]?.promotionId ?? "");
			const aborted = await h.service.abort?.(
				{ promotionId, reason: "bad release" },
				h.ctx(),
			);
			expect(aborted?.ok && aborted.value.state).toBe(
				PromotionState.ROLLING_OUT,
			);
			expect(aborted?.ok && aborted.value.reasons[0]?.code).toBe(
				PROMOTION_REASON.aborted,
			);
			running.resolve();
			const promoted = await promoting;
			expect(promoted.ok && promoted.value.state).toBe(PromotionState.FAILED);
			expect(h.verification.started).toHaveLength(0);
			expect(h.rollouts.rollbacks).toEqual(["rollout-1"]);
			expect((await h.desired.current(camp("dev-1")))?.buildId).toBe("f0");
		});

		it("keeps another Camp of the group from qualifying the aborted build", async () => {
			const h = harness();
			const promotionId = await verifying(h);
			h.verification.verdictByCamp.set(
				"staging-1",
				VerificationVerdict.UNSPECIFIED,
			);
			h.verification.pending = false;
			const qualify = h.build.qualify.bind(h.build);
			vi.spyOn(h.build, "qualify").mockImplementation(async (...input) => {
				const result = await qualify(...input);
				await h
					.restart()
					.abort?.({ promotionId, reason: "bad release" }, h.ctx());
				return result;
			});
			await h.service.tick(h.ctx());
			await h.service.tick(h.ctx());
			expect(
				h.store.all.filter((event) => event.type === CD_EVENTS.EnvPromoted),
			).toHaveLength(0);
			expect((await h.service.get(promotionId))?.state).toBe(
				PromotionState.FAILED,
			);
			for (const id of ["staging-1", "staging-2"])
				expect((await h.desired.current(camp(id)))?.buildId).toBe("f0");
		});

		it("restores a Camp when the abort lands just before its promotion is recorded", async () => {
			const h = harness();
			const promotionId = await verifying(h, ["staging-1"]);
			h.verification.pending = false;
			const append = h.store.append.bind(h.store);
			let raced = false;
			vi.spyOn(h.store, "append").mockImplementation(async (...input) => {
				if (!raced && input[1][0]?.type === CD_EVENTS.EnvPromoted) {
					raced = true;
					await h
						.restart()
						.abort?.({ promotionId, reason: "bad release" }, h.ctx());
				}
				return append(...input);
			});
			const rollback = vi
				.spyOn(h.rollouts, "rollback")
				.mockRejectedValue(new Error("provider unavailable"));
			await h.service.tick(h.ctx());
			expect(raced).toBe(true);
			const pending = await h.service.get(promotionId);
			expect(pending?.state).toBe(PromotionState.VERIFYING);
			expect(pending?.reasons[0]?.code).toBe(PROMOTION_REASON.aborted);
			rollback.mockRestore();
			h.clock.advance(HOUR);
			await h.service.tick(h.ctx());
			expect((await h.service.get(promotionId))?.state).toBe(
				PromotionState.FAILED,
			);
			expect((await h.desired.current(camp("staging-1")))?.buildId).toBe("f0");
		});

		it("keeps the abort reason when the Camp fails at the same moment", async () => {
			const h = harness();
			const promotionId = await verifying(h, ["staging-1"]);
			h.verification.pending = false;
			h.verification.verdict = VerificationVerdict.FAIL;
			const append = h.store.append.bind(h.store);
			let raced = false;
			vi.spyOn(h.store, "append").mockImplementation(async (...input) => {
				if (
					!raced &&
					input[1][0]?.meta?.idempotencyKey === "step:staging-1:failed"
				) {
					raced = true;
					await h
						.restart()
						.abort?.({ promotionId, reason: "bad release" }, h.ctx());
				}
				return append(...input);
			});
			await h.service.tick(h.ctx());
			expect(raced).toBe(true);
			await h.service.tick(h.ctx());
			const record = await h.service.get(promotionId);
			expect(record?.state).toBe(PromotionState.FAILED);
			expect(record?.reasons[0]?.code).toBe(PROMOTION_REASON.aborted);
		});

		it("cancels a promotion queued behind another one", async () => {
			const h = harness();
			const first = await verifying(h, ["staging-1"]);
			h.build.add("f2");
			h.pipelines.makeAvailable("shop", "staging", "f2");
			const queued = await h.service.promote(
				{
					buildId: fid("f2"),
					targets: [camp("staging-1")],
					idempotencyKey: "queued",
					pipeline: "shop",
					node: "staging",
				},
				h.ctx(),
			);
			if (!queued.ok) throw new Error("expected a queued promotion");
			expect(queued.value.state).toBe(PromotionState.QUEUED);
			const aborted = await h.service.abort?.(
				{
					promotionId: pid(queued.value.promotionId),
					reason: "wrong build",
				},
				h.ctx(),
			);
			expect(aborted?.ok && aborted.value.state).toBe(PromotionState.FAILED);
			h.verification.pending = false;
			await h.service.tick(h.ctx());
			expect((await h.service.get(first))?.state).toBe(PromotionState.PROMOTED);
			expect((await h.desired.current(camp("staging-1")))?.buildId).toBe("f1");
		});

		it("rolls back a rollout whose id was never journaled", async () => {
			const h = harness();
			h.build.add("f1");
			vi.spyOn(h.rollouts, "run").mockRejectedValueOnce(
				new Error("host stopped"),
			);
			const started = await h.service.promote(
				{ buildId: fid("f1"), targets: [camp("dev-1")], idempotencyKey: "p" },
				h.ctx(),
			);
			if (!started.ok) throw new Error("expected the promotion to start");
			vi.spyOn(h.rollouts, "plan").mockRejectedValue(new Error("replanned"));
			await h.restart().abort?.(
				{
					promotionId: pid(started.value.promotionId),
					reason: "bad release",
				},
				h.ctx(),
			);
			expect(h.rollouts.rollbacks).toHaveLength(1);
		});

		it("restores a driver-only promotion without its driver", async () => {
			const h = harness();
			h.build.add("f0");
			h.build.add("f1");
			h.desired.seed("dev-1", "f0", resolvedFor("dev-1", "alpha", "f0"));
			h.verification.pending = true;
			const started = await h.service.promote(
				{
					buildId: fid("f1"),
					targets: [camp("dev-1")],
					idempotencyKey: "canary",
					driverOnly: true,
				},
				h.ctx(),
			);
			if (!started.ok) throw new Error("expected the promotion to start");
			const promotionId = pid(started.value.promotionId);
			await h.service.tick(h.ctx(), { promotionId, allowDriverOnly: true });
			expect((await h.desired.current(camp("dev-1")))?.buildId).toBe("f1");
			vi.spyOn(h.rollouts, "rollback").mockRejectedValueOnce(
				new Error("host stopped"),
			);
			await h.service.abort?.({ promotionId, reason: "bad release" }, h.ctx());
			h.clock.advance(HOUR);
			await h.restart().tick(h.ctx());
			expect((await h.service.get(promotionId))?.state).toBe(
				PromotionState.FAILED,
			);
			expect((await h.desired.current(camp("dev-1")))?.buildId).toBe("f0");
		});

		it("closes a promotion that waits for approval before anything applies", async () => {
			const h = harness();
			h.build.add("f1");
			const proposed = await h.service.promote(
				{ buildId: fid("f1"), targets: [camp("dev-1")], idempotencyKey: "p" },
				h.ctx(AGENT),
			);
			if (!proposed.ok) throw new Error("expected a proposal");
			const promotionId = pid(proposed.value.promotionId);
			const aborted = await h.service.abort?.(
				{ promotionId, reason: "wrong build" },
				h.ctx(),
			);
			expect(aborted?.ok && aborted.value.state).toBe(PromotionState.FAILED);
			expect((await h.service.approve(promotionId, h.ctx(APPROVER))).ok).toBe(
				false,
			);
			expect(h.desired.applied).toHaveLength(0);
		});

		it("refuses callers without authority, blank reasons and finished promotions", async () => {
			const h = harness();
			const promotionId = await verifying(h);
			const code = async (
				ctx: ReturnType<typeof h.ctx>,
				reason = "stop",
				id = promotionId,
			) => {
				const result = await h.service.abort?.(
					{ promotionId: id, reason },
					ctx,
				);
				return result?.ok ? undefined : result?.reasons[0]?.code;
			};
			const recorded = h.store.all.length;
			expect(await code(h.ctx(AGENT))).toBe(PROMOTION_REASON.unauthorized);
			expect(await code({ ...h.ctx(), tenant: "other" })).toBe(
				PROMOTION_REASON.notFound,
			);
			expect(await code(h.ctx(), "  ")).toBe(PROMOTION_REASON.invalidRequest);
			expect(await code(h.ctx(), "stop", pid(`promo_${"0".repeat(24)}`))).toBe(
				PROMOTION_REASON.notFound,
			);
			h.authorizer.deny.add("promotion.abort");
			expect(await code(h.ctx())).toBe("authz-denied");
			h.authorizer.deny.clear();
			expect(h.store.all.length).toBe(recorded);
			h.verification.pending = false;
			await h.service.tick(h.ctx());
			expect((await h.service.get(promotionId))?.state).toBe(
				PromotionState.PROMOTED,
			);
			expect(await code(h.ctx())).toBe(PROMOTION_REASON.notInFlight);
		});
	});

	it("an agent principal gets a proposal only; a human approval applies it", async () => {
		const h = harness();
		h.build.add("f1");
		const proposed = await h.service.promote(
			{ buildId: fid("f1"), targets: [camp("dev-1")], idempotencyKey: "p" },
			h.ctx(AGENT),
		);
		expect(proposed.ok).toBe(true);
		if (!proposed.ok) return;
		expect(proposed.value.proposal).toBe(true);
		expect(proposed.value.state).toBe(PromotionState.AWAITING_APPROVAL);
		expect(h.desired.applied).toHaveLength(0);
		expect([...h.desired.deltas.values()][0]?.delta.proposal).toBe(true);
		const self = await h.service.approve(
			pid(proposed.value.promotionId),
			h.ctx(AGENT),
		);
		expect(self.ok).toBe(false);
		const approved = await h.service.approve(
			pid(proposed.value.promotionId),
			h.ctx(APPROVER),
		);
		expect(approved.ok && approved.value.state).toBe(PromotionState.PROMOTED);
		expect(h.desired.applied).toHaveLength(1);
	});

	it("a promotion requested during a freeze waits in AWAITING_WINDOW and proceeds when it opens (§10)", async () => {
		const h = harness();
		h.build.add("f1");
		h.gate.window = {
			open: false,
			rollbackAllowed: true,
			activeFreezes: ["holiday"],
			overrides: [],
			nextOpenAtMs: h.clock.now() + HOUR,
		};
		const result = await h.service.promote(
			{ buildId: fid("f1"), targets: [camp("dev-1")], idempotencyKey: "w" },
			h.ctx(),
		);
		expect(result.ok && result.value.state).toBe(
			PromotionState.AWAITING_WINDOW,
		);
		expect(h.desired.applied).toHaveLength(0);
		h.gate.window = {
			open: true,
			rollbackAllowed: true,
			activeFreezes: [],
			overrides: [],
		};
		h.clock.advance(HOUR);
		expect(result.ok).toBe(true);
		if (!result.ok) throw new Error("expected the promotion to wait");
		await h.service.tick(h.ctx());
		expect((await h.service.get(pid(result.value.promotionId)))?.state).toBe(
			PromotionState.PROMOTED,
		);
		expect(WINDOW_CLOSED).toBe("window-closed");
	});

	it("I13: yanked builds never start and never continues", async () => {
		const h = harness();
		h.build.add("f1");
		h.build.unusable.add("f1");
		const start = await h.service.promote(
			{ buildId: fid("f1"), targets: [camp("dev-1")], idempotencyKey: "y" },
			h.ctx(),
		);
		expect(start.ok).toBe(false);
		if (!start.ok)
			expect(start.reasons[0]?.code).toBe(PROMOTION_REASON.buildUnusable);
		h.build.unusable.delete("f1");
		h.verification.pending = true;
		const running = await h.service.promote(
			{ buildId: fid("f1"), targets: [camp("dev-1")], idempotencyKey: "y2" },
			h.ctx(),
		);
		expect(running.ok).toBe(true);
		if (!running.ok) throw new Error("expected the promotion to start");
		h.build.unusable.add("f1");
		await h.service.tick(h.ctx());
		expect((await h.service.get(pid(running.value.promotionId)))?.state).toBe(
			PromotionState.FAILED,
		);
	});

	describe("lineage for placement-based nodes (D21, I16)", () => {
		const placedPipeline = (h: ReturnType<typeof harness>) =>
			h.pipelines.define("fleet", [
				pipelineNode("staging", { campIds: ["staging-1"] }),
				pipelineNode("prod", { placement: "eu-prod", fromNodes: ["staging"] }),
			]);
		const decided =
			(camps: readonly string[]): PlacedCamps =>
			async ({ pipeline, node }) =>
				pipeline === "fleet" && node === "prod" ? camps : undefined;

		it("refuses builds not available at a placed prod node when promoted with no pipeline", async () => {
			const h = harness({ placed: decided(["prod-eu-1", "prod-eu-2"]) });
			placedPipeline(h);
			h.build.add("f1");
			const bypass = await h.service.promote(
				{
					buildId: fid("f1"),
					targets: [camp("prod-eu-1")],
					idempotencyKey: "p",
				},
				h.ctx(),
			);
			expect(bypass.ok).toBe(false);
			if (bypass.ok) throw new Error("expected lineage refusal");
			expect(bypass.reasons[0]?.code).toBe(LINEAGE_UNSATISFIED);
			expect(bypass.reasons[0]?.message).toMatch(/prod-eu-1 \(fleet\/prod\)/);
			const free = await h.service.promote(
				{
					buildId: fid("f1"),
					targets: [camp("dev-1")],
					idempotencyKey: "p2",
				},
				h.ctx(),
			);
			expect(free.ok).toBe(true);
		});

		it("fails closed when the placed node's decision cannot be resolved", async () => {
			for (const h of [harness(), harness({ placed: async () => undefined })]) {
				placedPipeline(h);
				h.build.add("f1");
				const bypass = await h.service.promote(
					{
						buildId: fid("f1"),
						targets: [camp("dev-1")],
						idempotencyKey: "u",
					},
					h.ctx(),
				);
				expect(bypass.ok).toBe(false);
				if (bypass.ok) throw new Error("expected lineage refusal");
				expect(bypass.reasons[0]?.code).toBe(LINEAGE_UNSATISFIED);
				expect(bypass.reasons[0]?.message).toMatch(/placement unresolved/);
				h.pipelines.makeAvailable("fleet", "prod", "f1");
				const named = await h.service.promote(
					{
						buildId: fid("f1"),
						targets: [camp("prod-eu-1")],
						idempotencyKey: "u2",
						pipeline: "fleet",
						node: "prod",
					},
					h.ctx(),
				);
				expect(named.ok).toBe(false);
				if (named.ok) throw new Error("expected placement refusal");
				expect(named.reasons[0]?.code).toBe(
					PROMOTION_REASON.placementUnresolved,
				);
			}
		});

		it("refuses a target outside the placement when the placed node is named", async () => {
			const h = harness({ placed: decided(["prod-eu-1"]) });
			placedPipeline(h);
			h.build.add("f1");
			h.pipelines.makeAvailable("fleet", "prod", "f1");
			const outside = await h.service.promote(
				{
					buildId: fid("f1"),
					targets: [camp("prod-us-1")],
					idempotencyKey: "o",
					pipeline: "fleet",
					node: "prod",
				},
				h.ctx(),
			);
			expect(outside.ok).toBe(false);
			if (outside.ok) throw new Error("expected target-outside-node refusal");
			expect(outside.reasons[0]?.code).toBe(PROMOTION_REASON.targetOutsideNode);
			const inside = await h.service.promote(
				{
					buildId: fid("f1"),
					targets: [camp("prod-eu-1")],
					idempotencyKey: "i",
					pipeline: "fleet",
					node: "prod",
				},
				h.ctx(),
			);
			expect(inside.ok).toBe(true);
		});
	});

	it("hooks: BEFORE_APPLY runbook failure rejects before apply and ON_FAILURE runs", async () => {
		const h = harness();
		const reuse = vi.fn(async () => undefined);
		h.rollouts.passingVerificationFor = reuse;
		h.pipelines.define("shop", [
			pipelineNode("dev", {
				campIds: ["dev-1"],
				hooks: [
					{
						kind: HookKind.RUNBOOK,
						point: HookPoint.BEFORE_APPLY,
						ref: "runbooks/precheck.json",
					},
					{ kind: HookKind.NOTIFY, point: HookPoint.ON_FAILURE, ref: "ops" },
					{
						kind: HookKind.SUITE,
						point: HookPoint.AFTER_CONVERGED,
						ref: "smoke",
					},
				],
			}),
		]);
		h.build.add("f1");
		h.pipelines.makeAvailable("shop", "dev", "f1");
		h.runbooks.failing.add("runbooks/precheck.json");
		const result = await h.service.promote(
			{
				buildId: fid("f1"),
				targets: [camp("dev-1")],
				idempotencyKey: "h",
				pipeline: "shop",
				node: "dev",
			},
			h.ctx(),
		);
		expect(result.ok && result.value.state).toBe(PromotionState.REJECTED);
		expect(h.desired.applied).toHaveLength(0);
		expect(h.notify.sent.map((s) => s.channel)).toEqual(["ops"]);
		h.runbooks.failing.clear();
		const again = await h.service.promote(
			{
				buildId: fid("f1"),
				targets: [camp("dev-1")],
				idempotencyKey: "h2",
				pipeline: "shop",
				node: "dev",
			},
			h.ctx(),
		);
		expect(again.ok && again.value.state).toBe(PromotionState.PROMOTED);
		expect(h.suites.runs).toEqual(["smoke"]);
		expect(reuse).not.toHaveBeenCalled();
		expect(h.verification.started).toHaveLength(1);
		expect(h.build.qualifiedList.map((q) => [q.campId, q.node])).toEqual([
			["dev-1", "dev"],
		]);
	});

	it("resumes from its journal after a restart (crash between ticks)", async () => {
		const h = harness();
		h.build.add("f1");
		h.verification.pending = true;
		const result = await h.service.promote(
			{ buildId: fid("f1"), targets: [camp("dev-1")], idempotencyKey: "r" },
			h.ctx(),
		);
		if (!result.ok) throw new Error("expected request");
		const restarted = h.restart();
		h.verification.pending = false;
		await restarted.tick(h.ctx());
		expect((await restarted.get(pid(result.value.promotionId)))?.state).toBe(
			PromotionState.PROMOTED,
		);
		expect(h.desired.applied).toHaveLength(1);
		expect(h.rollouts.plans).toHaveLength(1);
		expect(h.verification.started).toHaveLength(1);
		const steps = h.store
			.stream(CD_STREAMS.promotion(result.value.promotionId))
			.filter((e) => e.type === "saga.StepEmitted");
		expect(new Set(steps.map((e) => JSON.stringify(e.data))).size).toBe(
			steps.length,
		);
		expect(
			steps.some((e) => JSON.stringify(e.data).includes(STEP.qualified)),
		).toBe(true);
	});

	it("a gate denial rejects the Delta and records the gate's reasons", async () => {
		const h = harness();
		h.build.add("f1");
		h.gate.denyCamps.add("dev-1");
		const result = await h.service.promote(
			{ buildId: fid("f1"), targets: [camp("dev-1")], idempotencyKey: "d" },
			h.ctx(),
		);
		expect(result.ok && result.value.state).toBe(PromotionState.REJECTED);
		if (result.ok)
			expect(result.value.reasons.map((r) => r.code)).toEqual([
				PROMOTION_REASON.gateDenied,
				"policy-denied",
			]);
		expect([...h.desired.deltas.values()][0]?.status).toBe("rejected");
	});

	it("an approval expires after the TTL and the promotion is refused", async () => {
		const h = harness();
		h.build.add("f1");
		h.gate.effect = "require-approval";
		const result = await h.service.promote(
			{ buildId: fid("f1"), targets: [camp("dev-1")], idempotencyKey: "e" },
			h.ctx(),
		);
		expect(result.ok && result.value.state).toBe(
			PromotionState.AWAITING_APPROVAL,
		);
		expect(h.notify.sent.map((s) => s.channel)).toEqual(["a2h"]);
		h.clock.advance(25 * HOUR);
		await h.service.tick(h.ctx());
		if (result.ok) {
			const record = await h.service.get(pid(result.value.promotionId));
			expect(record?.state).toBe(PromotionState.REJECTED);
			expect(record?.reasons[0]?.code).toBe(PROMOTION_REASON.approvalExpired);
		}
	});

	it("a port that throws is transient: nothing is decided and the next tick retries", async () => {
		const h = harness();
		h.build.add("f1");
		const plan = h.rollouts.plan.bind(h.rollouts);
		let failures = 1;
		h.rollouts.plan = async (input, ctx) => {
			if (failures > 0) {
				failures -= 1;
				throw new Error("orchestrator unavailable");
			}
			return plan(input, ctx);
		};
		const result = await h.service.promote(
			{ buildId: fid("f1"), targets: [camp("dev-1")], idempotencyKey: "t" },
			h.ctx(),
		);
		expect(result.ok && result.value.state).toBe(PromotionState.ROLLING_OUT);
		expect(h.store.events("saga.Compensated")).toHaveLength(0);
		expect(h.telemetry.named(PROMOTION_METRIC.stepError)).toHaveLength(1);
		await h.service.tick(h.ctx());
		if (result.ok)
			expect((await h.service.get(pid(result.value.promotionId)))?.state).toBe(
				PromotionState.PROMOTED,
			);
	});

	it("a Camp that fails before apply releases its open Delta, so the next promotion can open one", async () => {
		const h = harness();
		h.build.add("f1");
		h.build.add("f2");
		h.gate.effect = "require-approval";
		const denied = await h.service.promote(
			{ buildId: fid("f1"), targets: [camp("dev-1")], idempotencyKey: "d1" },
			h.ctx(),
		);
		if (!denied.ok) throw new Error("expected request");
		await h.approvals.decide(
			{
				requestId: `promotion:${denied.value.promotionId}/dev-1`,
				approve: false,
			},
			h.ctx(APPROVER),
		);
		await h.service.tick(h.ctx());
		expect((await h.service.get(pid(denied.value.promotionId)))?.state).toBe(
			PromotionState.REJECTED,
		);
		expect([...h.desired.deltas.values()][0]?.status).toBe("rejected");
		h.gate.effect = "allow";
		const next = await h.service.promote(
			{ buildId: fid("f2"), targets: [camp("dev-1")], idempotencyKey: "d2" },
			h.ctx(),
		);
		expect(next.ok && next.value.state).toBe(PromotionState.PROMOTED);
	});

	it("an approved proposal's Delta stops being a proposal before it is applied", async () => {
		const h = harness();
		h.build.add("f1");
		const proposed = await h.service.promote(
			{ buildId: fid("f1"), targets: [camp("dev-1")], idempotencyKey: "pp" },
			h.ctx(AGENT),
		);
		if (!proposed.ok) throw new Error("expected proposal");
		const updates: boolean[] = [];
		const update = h.desired.update.bind(h.desired);
		h.desired.update = async (delta) => {
			updates.push(delta.proposal);
			return update(delta);
		};
		await h.service.approve(pid(proposed.value.promotionId), h.ctx(APPROVER));
		expect(updates).toEqual([false]);
		expect(h.desired.applied).toHaveLength(1);
	});

	it("lists promotions newest first and filters by Camp", async () => {
		const h = harness();
		h.build.add("f1");
		await h.service.promote(
			{ buildId: fid("f1"), targets: [camp("dev-1")], idempotencyKey: "1" },
			h.ctx(),
		);
		h.clock.advance(MINUTE);
		await h.service.promote(
			{ buildId: fid("f1"), targets: [camp("dev-2")], idempotencyKey: "2" },
			h.ctx(),
		);
		const all = await h.service.list();
		expect(all.map((p) => p.targetCampIds[0])).toEqual(["dev-2", "dev-1"]);
		expect(
			(await h.service.list({ campId: camp("dev-1") })).map(
				(p) => p.idempotencyKey,
			),
		).toEqual(["1"]);
		expect(await h.service.list({ limit: 1 })).toHaveLength(1);
	});
});

it("requires an explicit authorization result for both approval and rejection", async () => {
	const h = harness();
	h.build.add("f1");
	const proposed = await h.service.promote(
		{
			buildId: fid("f1"),
			targets: [camp("dev-1")],
			idempotencyKey: "decision",
		},
		h.ctx(AGENT),
	);
	if (!proposed.ok) throw new Error("Expected proposal");
	const id = pid(proposed.value.promotionId);
	for (const result of [
		{ ok: "false", value: { proposalOnly: false } },
		{ ok: true, value: {} },
	]) {
		Object.defineProperty(h.authorizer, "authorize", {
			value: async () => result,
			configurable: true,
		});
		expect((await h.service.approve(id, h.ctx(APPROVER))).ok).toBe(false);
		expect((await h.service.reject?.(id, "stop", h.ctx(APPROVER)))?.ok).toBe(
			false,
		);
	}
	expect((await h.service.get(id))?.state).toBe(
		PromotionState.AWAITING_APPROVAL,
	);
	expect(h.desired.applied).toHaveLength(0);
});
