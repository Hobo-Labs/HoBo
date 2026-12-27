import type { PrincipalRef } from "@hobo/core";
import { describe, expect, it, vi } from "vitest";
import {
	PromotionState,
	VerificationVerdict,
} from "../../src/_generated/cd_pb.js";
import type { Refusal, VerificationId } from "../../src/ports.js";
import { PROMOTION_REASON } from "../../src/promotion/index.js";
import { reason, refuse } from "../../src/promotion/reasons.js";
import {
	createDeliveryActions,
	DELIVERY_ACTION_EVENTS,
	DELIVERY_ACTION_REASON,
	type DeliveryAction,
	type DeliveryActionResult,
	type DeliveryScope,
	deliveryActionResponse,
	openProposals,
	parseDeliveryAction,
	releaseVerbFor,
} from "../../src/service/delivery-actions.js";
import {
	type ReleaseActionRole,
	roleAdmits,
} from "../../src/service/release-actions.js";
import { resolvedFor } from "../promotion/doubles.js";
import { harness } from "../promotion/harness.js";
import {
	AGENT,
	APPROVER,
	camp,
	DAY,
	fid,
	OPERATOR,
	TENANT,
} from "../promotion/store.js";

type Outcome = Awaited<
	ReturnType<ReturnType<typeof createDeliveryActions>["dispatch"]>
>;

const VERIFICATION = `ver-${"1".repeat(32)}`;
const RERUN = `ver-${"2".repeat(32)}` as VerificationId;
const NOWHERE: DeliveryScope = { admits: async () => false };
const SHOP: DeliveryScope = { admits: async (app) => app === "acme/shop" };

function world() {
	const h = harness();
	for (const build of ["f0", "f1"]) h.build.add(build);
	h.desired.seed("staging-1", "f0", resolvedFor("staging-1", "alpha", "f0"));
	const reruns: string[] = [];
	const refusals: Refusal[] = [];
	const actions = () =>
		createDeliveryActions({
			store: h.store,
			tenant: TENANT,
			now: h.clock.now,
			cd: {
				build: h.build,
				promotions: h.restart(),
				pipelines: h.pipelines,
				desired: h.desired,
				authorizer: h.authorizer,
				verification: {
					start: h.verification.start.bind(h.verification),
					tick: h.verification.tick.bind(h.verification),
					get: async () => {
						const id = await h.verification.start({
							campId: camp("staging-1"),
							buildId: fid("f1"),
							cohortAware: false,
							spec: undefined as never,
						});
						return h.verification.get(id);
					},
				},
				verificationCommands: {
					async rerun(input) {
						const refusal = refusals.pop();
						if (refusal) return refusal;
						reruns.push(input.reason);
						return { ok: true, value: RERUN };
					},
					async stop() {
						throw new Error("not used");
					},
				},
			},
		});
	const running = async () => {
		h.verification.pending = true;
		const started = await h.service.promote(
			{
				buildId: fid("f1"),
				targets: [camp("staging-1")],
				idempotencyKey: "bad",
			},
			h.ctx(),
		);
		if (!started.ok) throw new Error("expected the promotion to start");
		return started.value.promotionId;
	};
	return { h, actions, running, reruns, refusals };
}

function value(outcome: Outcome): DeliveryActionResult {
	if (!outcome.ok)
		throw new Error(outcome.reasons.map((item) => item.code).join());
	return outcome.value;
}

const code = (outcome: Outcome) =>
	outcome.ok ? undefined : outcome.reasons[0]?.code;

describe("delivery actions", () => {
	it("lets an agent propose an abort that acts only once a person approves it", async () => {
		const { h, actions, running } = world();
		const id = await running();
		const abort: DeliveryAction = {
			verb: "abort",
			id,
			reason: "error rate doubled",
		};
		const proposed = value(await actions().dispatch(abort, h.ctx(AGENT)));
		expect(proposed).toMatchObject({
			status: "proposed",
			proposal: { state: "awaiting-approval" },
		});
		expect(value(await actions().dispatch(abort, h.ctx(AGENT))).id).toBe(
			proposed.id,
		);
		expect((await h.desired.current(camp("staging-1")))?.buildId).toBe("f1");
		const approve: DeliveryAction = { verb: "approve", id: proposed.id };
		expect(code(await actions().dispatch(approve, h.ctx(AGENT)))).toBe(
			DELIVERY_ACTION_REASON.unauthorized,
		);
		h.authorizer.deny.add("promotion.abort");
		expect(code(await actions().dispatch(approve, h.ctx(APPROVER)))).toBe(
			"authz-denied",
		);
		h.authorizer.deny.delete("promotion.abort");
		expect(value(await actions().dispatch(approve, h.ctx(APPROVER)))).toEqual(
			expect.objectContaining({ status: "applied", verb: "abort", id }),
		);
		expect((await h.desired.current(camp("staging-1")))?.buildId).toBe("f0");
		const recorded = h.store.all.length;
		expect(
			value(await actions().dispatch(approve, h.ctx(APPROVER))),
		).toMatchObject({ status: "applied", id });
		expect(h.store.all).toHaveLength(recorded);
		expect(await actions().proposals()).toMatchObject([
			{
				state: "settled",
				proposal: { proposedBy: "agent:agent-7" },
				decided: { decidedBy: "user:lead@acme" },
				settled: { outcome: "applied", subject: id },
			},
		]);
	});

	it("only proposes an action when asked to propose, whoever asks", async () => {
		const { h, actions, running } = world();
		const abort = {
			verb: "abort",
			id: await running(),
			reason: "canary errors",
		} as const;
		expect(
			value(await actions().propose(abort, h.ctx(APPROVER))),
		).toMatchObject({
			status: "proposed",
			proposal: { state: "awaiting-approval" },
		});
		expect((await h.desired.current(camp("staging-1")))?.buildId).toBe("f1");
		h.authorizer.deny.add("promotion.abort");
		expect(code(await actions().propose(abort, h.ctx(AGENT)))).toBe(
			"authz-denied",
		);
	});

	it("lets only the proposer withdraw a request, and then refuses to approve it", async () => {
		const { h, actions, running } = world();
		const abort = {
			verb: "abort",
			id: await running(),
			reason: "canary errors",
		} as const;
		const { id } = value(await actions().propose(abort, h.ctx(AGENT)));
		const withdrawal = { id, reason: "the incident ended" };
		expect(code(await actions().withdraw(withdrawal, h.ctx(APPROVER)))).toBe(
			DELIVERY_ACTION_REASON.notFound,
		);
		value(await actions().withdraw(withdrawal, h.ctx(AGENT)));
		expect(
			code(await actions().dispatch({ verb: "approve", id }, h.ctx(APPROVER))),
		).toBe(DELIVERY_ACTION_REASON.closed);
		expect(openProposals(await actions().proposals(), "acme/shop")).toEqual([]);
		expect((await h.desired.current(camp("staging-1")))?.buildId).toBe("f1");

		const again = value(
			await actions().propose({ ...abort, reason: "again" }, h.ctx(AGENT)),
		);
		value(
			await actions().dispatch(
				{ verb: "approve", id: again.id },
				h.ctx(APPROVER),
			),
		);
		expect(
			code(
				await actions().withdraw(
					{ id: again.id, reason: "too late" },
					h.ctx(AGENT),
				),
			),
		).toBe(DELIVERY_ACTION_REASON.closed);
	});

	it("grants a canary trial only through an agent's proposal that a person approves", async () => {
		const { h, actions, running } = world();
		const trial: DeliveryAction = {
			verb: "canary-trial",
			id: await running(),
			campId: "staging-1",
			mode: "manual",
			scope: "a".repeat(64),
			reason: "error rate doubled",
			idempotencyKey: "incident-1",
		};
		expect(code(await actions().dispatch(trial, h.ctx(APPROVER)))).toBe(
			DELIVERY_ACTION_REASON.unsupported,
		);
		const { id } = value(await actions().dispatch(trial, h.ctx(AGENT)));
		const approve: DeliveryAction = { verb: "approve", id };
		expect(code(await actions().dispatch(approve, h.ctx(AGENT)))).toBe(
			DELIVERY_ACTION_REASON.unauthorized,
		);
		expect((await h.desired.current(camp("staging-1")))?.buildId).toBe("f1");
		value(await actions().dispatch(approve, h.ctx(APPROVER)));
		expect(await actions().proposals()).toMatchObject([
			{
				proposal: { action: trial, proposedBy: "agent:agent-7" },
				decided: { decision: "approved", decidedBy: "user:lead@acme" },
				settled: { outcome: "applied", subject: trial.id },
			},
		]);
		expect((await h.desired.current(camp("staging-1")))?.buildId).toBe("f1");
	});

	it("keeps a rejected or expired proposal from acting", async () => {
		const { h, actions, reruns } = world();
		const retry = (reason: string): DeliveryAction => ({
			verb: "retry-verification",
			id: VERIFICATION,
			reason,
			idempotencyKey: "k",
		});
		const first = value(
			await actions().dispatch(retry("probe down"), h.ctx(AGENT)),
		);
		const reject: DeliveryAction = {
			verb: "reject",
			id: first.id,
			reason: "probe is fine",
		};
		expect(
			value(await actions().dispatch(reject, h.ctx(APPROVER))).status,
		).toBe("rejected");
		expect(
			code(
				await actions().dispatch(
					{ verb: "approve", id: first.id },
					h.ctx(APPROVER),
				),
			),
		).toBe(DELIVERY_ACTION_REASON.closed);
		const second = value(
			await actions().dispatch(retry("probe back"), h.ctx(AGENT)),
		);
		h.clock.advance(DAY + 1);
		const approveSecond: DeliveryAction = { verb: "approve", id: second.id };
		expect(code(await actions().dispatch(approveSecond, h.ctx(APPROVER)))).toBe(
			DELIVERY_ACTION_REASON.closed,
		);
		expect(reruns).toEqual([]);
		const renewed = value(
			await actions().dispatch(retry("probe back"), h.ctx(AGENT)),
		);
		expect(renewed.id).not.toBe(second.id);
		expect(
			value(
				await actions().dispatch(
					{ verb: "approve", id: renewed.id },
					h.ctx(APPROVER),
				),
			).id,
		).toBe(RERUN);
		expect(reruns).toEqual(["probe back"]);
	});

	it("answers a repeated request with the decision once one is recorded", async () => {
		const { h, actions, running } = world();
		const id = await running();
		const abort: DeliveryAction = { verb: "abort", id, reason: "bad" };
		const send = (action: DeliveryAction, who = AGENT) =>
			actions().dispatch(action, h.ctx(who));
		const rejected = value(await send(abort)).id;
		await send({ verb: "reject", id: rejected, reason: "noise" }, APPROVER);
		const refused = await send(abort);
		expect(code(refused)).toBe(DELIVERY_ACTION_REASON.closed);
		expect(refused.ok || refused.reasons[0]?.message).toContain("noise");
		const again = { ...abort, reason: "still bad" };
		await send({ verb: "approve", id: value(await send(again)).id }, APPROVER);
		expect(value(await send(again))).toMatchObject({ status: "applied", id });
	});

	it.each([
		"verification-still-running",
		"verification-suite-unsupported",
		PROMOTION_REASON.contractUncertain,
	])(
		"keeps an approved proposal open when it cannot run yet: %s",
		async (cause) => {
			const { h, actions, refusals, reruns } = world();
			const { id } = value(
				await actions().dispatch(
					{
						verb: "retry-verification",
						id: VERIFICATION,
						reason: "probe back",
						idempotencyKey: "k",
					},
					h.ctx(AGENT),
				),
			);
			const approve = () =>
				actions().dispatch({ verb: "approve", id }, h.ctx(APPROVER));
			const open = async () =>
				openProposals(await actions().proposals(), "acme/shop").map(
					({ proposalId }) => proposalId,
				);
			refusals.push(refuse(reason(cause, "not yet", "Try again.")));
			expect(code(await approve())).toBe(cause);
			expect(await open()).toEqual([id]);
			expect(value(await approve()).id).toBe(RERUN);
			expect(reruns).toEqual(["probe back"]);
			expect(await open()).toEqual([]);
		},
	);

	it("refuses a rollback key that ended before the Camp changed", async () => {
		const { h, actions } = world();
		const rollback: DeliveryAction = {
			verb: "rollback",
			campId: "staging-1",
			reason: "error rate doubled",
			idempotencyKey: "undo",
		};
		const seed = (build: string, set: string) =>
			h.desired.seed("staging-1", build, resolvedFor("staging-1", set, build));
		seed("f1", "beta");
		const first = value(await actions().dispatch(rollback, h.ctx(OPERATOR)));
		expect(
			value(await actions().dispatch(rollback, h.ctx(AGENT))),
		).toMatchObject({ status: "applied", id: first.id });
		h.build.add("f2");
		seed("f2", "gamma");
		const recorded = h.store.all.length;
		expect(code(await actions().dispatch(rollback, h.ctx(AGENT)))).toBe(
			DELIVERY_ACTION_REASON.ended,
		);
		expect(h.store.all).toHaveLength(recorded);
	});

	it("maps each verb to the release role that may use it", () => {
		const allowed = (role: ReleaseActionRole, principal: PrincipalRef) =>
			(
				[
					"promote-origin",
					"approve",
					"reject",
					"abort",
					"retry-verification",
					"rollback",
				] as const
			).filter((verb) => roleAdmits(role, releaseVerbFor(principal, verb)));
		expect(allowed("reader", OPERATOR)).toEqual([]);
		expect(allowed("proposal-agent", OPERATOR)).toEqual([]);
		expect(allowed("approver", OPERATOR)).toEqual(["approve", "reject"]);
		expect(allowed("executor", OPERATOR)).toEqual([
			"promote-origin",
			"abort",
			"retry-verification",
		]);
		expect(allowed("incident-operator", OPERATOR)).toEqual([
			"abort",
			"rollback",
		]);
		expect(allowed("proposal-agent", AGENT)).toEqual([
			"promote-origin",
			"reject",
			"abort",
			"retry-verification",
			"rollback",
		]);
	});

	it("hides another owner's deliveries and proposals, and another tenant's", async () => {
		const { h, actions, running } = world();
		const id = await running();
		const proposed = value(
			await actions().dispatch(
				{ verb: "abort", id, reason: "bad" },
				h.ctx(AGENT),
				SHOP,
			),
		);
		const recorded = h.store.all.length;
		const attempts: DeliveryAction[] = [
			{ verb: "abort", id, reason: "bad" },
			{ verb: "reject", id, reason: "bad" },
			{ verb: "approve", id: proposed.id },
			{ verb: "reject", id: proposed.id, reason: "bad" },
			{
				verb: "rollback",
				campId: "staging-1",
				reason: "bad",
				idempotencyKey: "k",
			},
			{
				verb: "retry-verification",
				id: VERIFICATION,
				reason: "bad",
				idempotencyKey: "k",
			},
			{
				verb: "promote-origin",
				pipeline: "shop",
				node: "prod",
				origin: "ci",
				idempotencyKey: "k",
			},
		];
		for (const action of attempts) {
			const refusals = [
				await actions().dispatch(action, h.ctx(OPERATOR), NOWHERE),
				await actions().dispatch(action, {
					...h.ctx(OPERATOR),
					tenant: "other",
				}),
			];
			for (const refused of refusals) {
				expect(code(refused)).toBe(DELIVERY_ACTION_REASON.notFound);
				expect(deliveryActionResponse(refused).status).toBe(404);
			}
		}
		expect(h.store.all).toHaveLength(recorded);
	});

	it("rolls back for a person once and returns the same record for the same key", async () => {
		const { h, actions } = world();
		h.desired.seed("staging-1", "f1", resolvedFor("staging-1", "beta", "f1"));
		const rollback: DeliveryAction = {
			verb: "rollback",
			campId: "staging-1",
			reason: "error rate doubled",
			idempotencyKey: "undo",
		};
		const first = value(
			await actions().dispatch(rollback, h.ctx(OPERATOR), SHOP),
		);
		expect(first.promotion?.state).toBe(PromotionState.ROLLED_BACK);
		const recorded = h.store.all.length;
		const again = value(
			await actions().dispatch(rollback, h.ctx(OPERATOR), SHOP),
		);
		expect(again.id).toBe(first.id);
		expect(h.store.all).toHaveLength(recorded);
	});

	it("refuses an approved rollback once the Camp runs another build", async () => {
		const { h, actions } = world();
		h.desired.seed("staging-1", "f1", resolvedFor("staging-1", "beta", "f1"));
		const { id } = value(
			await actions().dispatch(
				{
					verb: "rollback",
					campId: "staging-1",
					reason: "error rate doubled",
					idempotencyKey: "undo",
				},
				h.ctx(AGENT),
			),
		);
		h.build.add("f2");
		h.desired.seed("staging-1", "f2", resolvedFor("staging-1", "gamma", "f2"));
		const recorded = h.store.all.length;
		expect(
			code(await actions().dispatch({ verb: "approve", id }, h.ctx(APPROVER))),
		).toBe(DELIVERY_ACTION_REASON.outdated);
		expect((await h.desired.current(camp("staging-1")))?.buildId).toBe("f2");
		expect(h.store.all).toHaveLength(recorded);
	});

	it("leaves a newer build in place when it arrives while approval is recorded", async () => {
		const { h, actions } = world();
		h.desired.seed("staging-1", "f1", resolvedFor("staging-1", "beta", "f1"));
		const { id } = value(
			await actions().dispatch(
				{
					verb: "rollback",
					campId: "staging-1",
					reason: "error rate doubled",
					idempotencyKey: "undo",
				},
				h.ctx(AGENT),
			),
		);
		h.build.add("f2");
		const append = h.store.append.bind(h.store);
		vi.spyOn(h.store, "append").mockImplementation(async (...input) => {
			const result = await append(...input);
			if (
				result.appended.some(
					({ type }) => type === DELIVERY_ACTION_EVENTS.decided,
				)
			)
				h.desired.seed(
					"staging-1",
					"f2",
					resolvedFor("staging-1", "gamma", "f2"),
				);
			return result;
		});
		const approve = () =>
			actions().dispatch({ verb: "approve", id }, h.ctx(APPROVER));
		expect(code(await approve())).toBe(PROMOTION_REASON.superseded);
		expect(code(await approve())).toBe(PROMOTION_REASON.superseded);
		expect((await h.desired.current(camp("staging-1")))?.buildId).toBe("f2");
		expect(openProposals(await actions().proposals(), "acme/shop")).toEqual([]);
	});

	it("reports an abort that has nothing left to stop", async () => {
		const { h, actions, running } = world();
		const id = await running();
		h.verification.pending = false;
		h.verification.verdict = VerificationVerdict.PASS;
		await h.service.tick(h.ctx());
		expect(
			code(
				await actions().dispatch(
					{ verb: "abort", id, reason: "late" },
					h.ctx(OPERATOR),
				),
			),
		).toBe(PROMOTION_REASON.notInFlight);
	});

	it.each([
		["an unknown verb", '{"verb":"restart","id":"x"}'],
		["a missing reason", `{"verb":"abort","id":"promo_${"0".repeat(24)}"}`],
		[
			"an unknown member",
			`{"verb":"approve","id":"promo_${"0".repeat(24)}","force":true}`,
		],
		["invalid JSON", "{"],
	])("refuses a body with %s", (_name, body) => {
		expect(parseDeliveryAction(new TextEncoder().encode(body))).toBeUndefined();
	});
});
