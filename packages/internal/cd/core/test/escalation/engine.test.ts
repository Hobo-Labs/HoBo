import { describe, expect, it } from "vitest";
import {
	createEscalations,
	ESCALATION_EVENTS,
	ESCALATION_LATE_ANSWER_MS,
	ESCALATION_METRICS,
	EscalationError,
	pageObligation,
} from "../../src/escalation/index.js";
import type { OtelMetricPoint } from "../../src/ports.js";
import { createClock, createJournal } from "../journal.js";
import {
	acknowledgedBy,
	contextOf,
	fakeReceiver,
	fakeRotation,
	INCIDENT,
	MINUTE,
	POLICY,
} from "./fakes.js";

function setup(...responders: string[]) {
	const clock = createClock();
	const store = createJournal(clock, "reconcile");
	const rotation = fakeRotation(...responders);
	const receiver = fakeReceiver(clock);
	const points: OtelMetricPoint[] = [];
	const telemetry = {
		async metrics(batch: readonly OtelMetricPoint[]) {
			points.push(...batch);
		},
		async spans() {},
	};
	const start = () =>
		createEscalations({ store, rotation, receiver, telemetry });
	const ctx = contextOf(clock);
	return {
		clock,
		store,
		rotation,
		receiver,
		points,
		ctx,
		start,
		types: () => store.log.map(({ event }) => event.type),
	};
}

describe("createEscalations", () => {
	it("pages the first responder and records attempt, acceptance, receipt and acknowledgement separately", async () => {
		const t = setup("ada", "grace");
		const escalations = t.start();
		await escalations.open(INCIDENT, POLICY, t.ctx);
		expect(t.receiver.requests.map((r) => r.responderId)).toEqual(["ada"]);
		expect(t.types()).toEqual([
			ESCALATION_EVENTS.opened,
			ESCALATION_EVENTS.attempted,
			ESCALATION_EVENTS.accepted,
		]);

		t.clock.advance(MINUTE);
		await escalations.tick(t.ctx);
		const delivered = await escalations.get(INCIDENT.incidentId, t.ctx);
		expect(delivered?.pages[0]?.deliveries).toHaveLength(1);
		expect(delivered?.answered).toBeUndefined();

		t.receiver.decision = acknowledgedBy("ada", t.clock.now());
		t.clock.advance(MINUTE);
		await escalations.tick(t.ctx);
		expect(t.types().slice(3)).toEqual([
			ESCALATION_EVENTS.delivered,
			ESCALATION_EVENTS.answered,
		]);
	});

	it("does not treat a delivery receipt as an acknowledgement", async () => {
		const t = setup("ada", "grace");
		const escalations = t.start();
		await escalations.open(INCIDENT, POLICY, t.ctx);
		t.clock.advance(MINUTE);
		await escalations.tick(t.ctx);
		const state = await escalations.get(INCIDENT.incidentId, t.ctx);
		const page = state?.pages[0];
		if (!state || !page) throw new Error("no page");
		expect(page.deliveries).toHaveLength(1);
		expect(pageObligation(state, page).satisfied).toBe(false);
		t.clock.advance(4 * MINUTE);
		await escalations.tick(t.ctx);
		expect(t.receiver.requests.map((r) => r.responderId)).toEqual([
			"ada",
			"grace",
		]);
	});

	it("escalates at the deadline and not before it", async () => {
		const t = setup("ada", "grace");
		const escalations = t.start();
		await escalations.open(INCIDENT, POLICY, t.ctx);
		t.clock.advance(5 * MINUTE - 1);
		await escalations.tick(t.ctx);
		expect(t.receiver.requests).toHaveLength(1);
		t.clock.advance(1);
		await escalations.tick(t.ctx);
		expect(t.receiver.requests.map((r) => r.responderId)).toEqual([
			"ada",
			"grace",
		]);
		expect(t.receiver.requests[1]?.pageRef).toBe("page-1");
	});

	it("reads the rotation again when it escalates", async () => {
		const t = setup("ada", "grace");
		const escalations = t.start();
		await escalations.open(INCIDENT, POLICY, t.ctx);
		t.rotation.responders = [
			{ responderId: "ada", level: 1 },
			{ responderId: "lin", level: 2 },
		];
		t.clock.advance(5 * MINUTE);
		await escalations.tick(t.ctx);
		expect(t.receiver.requests.at(-1)?.responderId).toBe("lin");
	});

	it("opens one escalation and sends one page for a repeated incident", async () => {
		const t = setup("ada");
		const escalations = t.start();
		await Promise.all([
			escalations.open(INCIDENT, POLICY, t.ctx),
			escalations.open(INCIDENT, POLICY, t.ctx),
			t.start().open({ ...INCIDENT, title: "Changed" }, POLICY, t.ctx),
		]);
		await escalations.open(INCIDENT, POLICY, t.ctx);
		expect(t.receiver.delivered.size).toBe(1);
		expect(
			t.types().filter((type) => type === ESCALATION_EVENTS.opened),
		).toHaveLength(1);
		expect(
			t.types().filter((type) => type === ESCALATION_EVENTS.accepted),
		).toHaveLength(1);
	});

	it("escalates once when two hosts reach the deadline together", async () => {
		const t = setup("ada", "grace");
		const first = t.start();
		const second = t.start();
		await first.open(INCIDENT, POLICY, t.ctx);
		t.clock.advance(5 * MINUTE);
		await Promise.all([first.tick(t.ctx), second.tick(t.ctx)]);
		expect([...t.receiver.delivered.values()].map((r) => r.step)).toEqual([
			1, 2,
		]);
		expect(
			t.types().filter((type) => type === ESCALATION_EVENTS.missed),
		).toHaveLength(1);
	});

	it("resends with the same key after a crash between the attempt and its result", async () => {
		const t = setup("ada");
		t.store.beforeAppend = (_stream, events) => {
			if (events[0]?.type === ESCALATION_EVENTS.accepted)
				throw new Error("process lost");
		};
		await t.start().open(INCIDENT, POLICY, t.ctx);
		expect(t.types().at(-1)).toBe(ESCALATION_EVENTS.attempted);
		t.store.beforeAppend = undefined;
		await t.start().tick(t.ctx);
		expect(t.receiver.requests).toHaveLength(2);
		expect(t.receiver.delivered.size).toBe(1);
		expect(t.types().at(-1)).toBe(ESCALATION_EVENTS.accepted);
	});

	it("keeps the deadline and the human decision across restarts", async () => {
		const t = setup("ada", "grace");
		await t.start().open(INCIDENT, POLICY, t.ctx);
		t.clock.advance(5 * MINUTE);
		await t.start().tick(t.ctx);
		expect(t.receiver.requests).toHaveLength(2);
		t.receiver.decision = acknowledgedBy("grace", t.clock.now());
		t.clock.advance(MINUTE);
		await t.start().tick(t.ctx);
		t.receiver.decision = undefined;
		const count = t.store.log.length;
		t.clock.advance(60 * MINUTE);
		const replayed = t.start();
		await replayed.tick(t.ctx);
		await replayed.open(INCIDENT, POLICY, t.ctx);
		expect(t.store.log).toHaveLength(count);
		expect(t.receiver.requests).toHaveLength(2);
		expect(
			(await replayed.get(INCIDENT.incidentId, t.ctx))?.answered,
		).toMatchObject({ responderId: "grace", decision: "acknowledged" });
	});

	it("honours an acknowledgement seen only when the deadline has passed", async () => {
		const t = setup("ada", "grace");
		const escalations = t.start();
		await escalations.open(INCIDENT, POLICY, t.ctx);
		t.receiver.decision = acknowledgedBy("ada", t.clock.now() + MINUTE);
		t.clock.advance(10 * MINUTE);
		await escalations.tick(t.ctx);
		expect(t.receiver.requests).toHaveLength(1);
		expect(t.types()).not.toContain(ESCALATION_EVENTS.missed);
	});

	it("moves to the next responder when the receiver rejects one", async () => {
		const t = setup("ada", "grace");
		t.receiver.outcome = ({ responderId }) =>
			responderId === "ada"
				? { status: "rejected", code: "assignee-refused" }
				: { status: "accepted", pageRef: "page-1" };
		await t.start().open(INCIDENT, POLICY, t.ctx);
		expect(t.receiver.requests.map((r) => r.responderId)).toEqual([
			"ada",
			"grace",
		]);
		expect(t.types()).toContain(ESCALATION_EVENTS.rejected);
	});

	it("keeps trying and reports the fault while every responder is rejected", async () => {
		const t = setup("ada", "grace");
		t.receiver.outcome = () => ({ status: "rejected", code: "refused" });
		const escalations = t.start();
		await escalations.open(INCIDENT, POLICY, t.ctx);
		for (let index = 0; index < 3; index += 1) {
			t.clock.advance(MINUTE);
			await expect(escalations.tick(t.ctx)).rejects.toThrow();
			t.clock.advance(4 * MINUTE);
			await expect(escalations.tick(t.ctx)).rejects.toThrow();
		}
		expect(t.receiver.requests.map((r) => r.responderId)).toEqual([
			"ada",
			"grace",
			"ada",
			"grace",
			"ada",
		]);
		expect(t.points.at(-1)?.attributes).toEqual({
			code: "escalation-undeliverable",
		});
		t.receiver.outcome = () => ({ status: "accepted", pageRef: "page-1" });
		for (let index = 0; index < 5; index += 1) {
			t.clock.advance(5 * MINUTE);
			await escalations.tick(t.ctx);
		}
		expect(t.receiver.requests.slice(5).map((r) => r.responderId)).toEqual([
			"grace",
			"ada",
			"ada",
			"grace",
		]);
		expect(t.types().at(-1)).toBe(ESCALATION_EVENTS.exhausted);
	});

	it("leaves the provider alone when an open incident is reported again", async () => {
		const t = setup("ada");
		const escalations = t.start();
		await escalations.open(INCIDENT, POLICY, t.ctx);
		t.receiver.blind = true;
		t.clock.advance(MINUTE);
		await escalations.open(INCIDENT, POLICY, t.ctx);
		expect(
			t.points.filter((point) => point.name === ESCALATION_METRICS.failures),
		).toEqual([]);
	});

	it("stops reading the provider a day after exhaustion, also after a restart", async () => {
		const t = setup("ada");
		const escalations = t.start();
		await escalations.open(INCIDENT, { ...POLICY, maxRounds: 1 }, t.ctx);
		t.clock.advance(5 * MINUTE);
		await escalations.tick(t.ctx);
		expect(t.types().at(-1)).toBe(ESCALATION_EVENTS.exhausted);
		t.receiver.blind = true;
		t.clock.advance(ESCALATION_LATE_ANSWER_MS - 1);
		await expect(escalations.tick(t.ctx)).rejects.toThrow();
		t.clock.advance(MINUTE);
		await escalations.tick(t.ctx);
		await t.start().tick(t.ctx);
	});

	it("repeats the rotation, reports exhaustion once and still records a late answer", async () => {
		const t = setup("ada", "grace");
		const escalations = t.start();
		await escalations.open(INCIDENT, POLICY, t.ctx);
		for (let index = 0; index < 6; index += 1) {
			t.clock.advance(5 * MINUTE);
			await escalations.tick(t.ctx);
		}
		expect(t.receiver.requests.map((r) => r.responderId)).toEqual([
			"ada",
			"grace",
			"ada",
			"grace",
		]);
		expect(
			t.points.filter(
				(point) =>
					point.name === ESCALATION_METRICS.facts &&
					point.attributes.fact === ESCALATION_EVENTS.exhausted,
			),
		).toHaveLength(1);
		const exhausted = await escalations.get(INCIDENT.incidentId, t.ctx);
		expect(exhausted?.pages.map((page) => page.deliveries.length)).toEqual([
			1, 1, 1, 1,
		]);
		t.receiver.decision = acknowledgedBy("ada", t.clock.now());
		t.clock.advance(MINUTE);
		await escalations.tick(t.ctx);
		expect(t.types().at(-1)).toBe(ESCALATION_EVENTS.answered);
	});

	it("retries an unavailable receiver without starting the deadline", async () => {
		const t = setup("ada", "grace");
		t.receiver.down = true;
		const escalations = t.start();
		await escalations.open(INCIDENT, POLICY, t.ctx);
		t.clock.advance(10 * MINUTE);
		await expect(escalations.tick(t.ctx)).rejects.toMatchObject({
			code: "escalation-advance-failed",
		});
		t.receiver.down = false;
		t.clock.advance(MINUTE);
		await escalations.tick(t.ctx);
		expect(new Set(t.receiver.requests.map((r) => r.idempotencyKey)).size).toBe(
			1,
		);
		const state = await escalations.get(INCIDENT.incidentId, t.ctx);
		expect(state?.pages[0]?.accepted?.deadlineAtMs).toBe(
			t.clock.now() + POLICY.ackTimeoutMs,
		);
	});

	it("escalates on time and reports the fault when the receiver cannot be read", async () => {
		const t = setup("ada", "grace");
		const escalations = t.start();
		await escalations.open(INCIDENT, POLICY, t.ctx);
		t.receiver.blind = true;
		t.clock.advance(5 * MINUTE);
		await expect(escalations.tick(t.ctx)).rejects.toBeInstanceOf(
			EscalationError,
		);
		expect(t.receiver.requests.at(-1)?.responderId).toBe("grace");
	});

	it("records the incident and reports a rotation with nobody on call", async () => {
		const t = setup();
		const escalations = t.start();
		await escalations.open(INCIDENT, POLICY, t.ctx);
		expect(t.types()).toEqual([ESCALATION_EVENTS.opened]);
		expect(
			t.points.find((point) => point.name === ESCALATION_METRICS.failures)
				?.attributes,
		).toEqual({ code: "escalation-no-responder" });
		t.rotation.responders = [{ responderId: "ada", level: 1 }];
		t.clock.advance(MINUTE);
		await escalations.tick(t.ctx);
		expect(t.receiver.requests.map((r) => r.responderId)).toEqual(["ada"]);
	});

	it("advances the healthy escalations when another one fails", async () => {
		const t = setup("ada");
		t.receiver.outcome = ({ title }) => {
			if (title === "bad") throw new Error("refused");
			return { status: "accepted", pageRef: "page-1" };
		};
		const escalations = t.start();
		await escalations.open(
			{ incidentId: "incident-bad", title: "bad" },
			POLICY,
			t.ctx,
		);
		await escalations.open(INCIDENT, POLICY, t.ctx);
		t.receiver.decision = acknowledgedBy("ada", t.clock.now());
		t.clock.advance(MINUTE);
		await expect(escalations.tick(t.ctx)).rejects.toThrow("1 of 2");
		expect(
			(await escalations.get(INCIDENT.incidentId, t.ctx))?.answered,
		).toBeDefined();
	});

	it("keeps tenants apart", async () => {
		const t = setup("ada");
		const other = contextOf(t.clock, "other");
		await t.start().open(INCIDENT, POLICY, t.ctx);
		const escalations = t.start();
		expect(await escalations.get(INCIDENT.incidentId, other)).toBeUndefined();
		t.clock.advance(5 * MINUTE);
		await escalations.tick(other);
		expect(t.receiver.requests).toHaveLength(1);
	});

	it("refuses a policy outside its limits before anything is recorded", async () => {
		const t = setup("ada");
		await expect(
			t.start().open(INCIDENT, { ...POLICY, ackTimeoutMs: 1 }, t.ctx),
		).rejects.toThrow();
		expect(t.store.log).toHaveLength(0);
	});
});
