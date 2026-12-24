import { expect, it } from "vitest";
import {
	createEscalationNotifier,
	createEscalations,
} from "../../src/escalation/index.js";
import type { NotificationPort } from "../../src/ports.js";
import { createClock, createJournal } from "../journal.js";
import { contextOf, fakeReceiver, fakeRotation, POLICY } from "./fakes.js";

function setup() {
	const clock = createClock();
	const receiver = fakeReceiver(clock);
	const forwarded: string[] = [];
	const otherwise: NotificationPort = {
		async notify({ channel }) {
			forwarded.push(channel);
		},
	};
	const notifier = createEscalationNotifier({
		escalations: createEscalations({
			store: createJournal(clock, "reconcile"),
			rotation: fakeRotation("ada"),
			receiver,
		}),
		channels: new Map([["on-call", POLICY]]),
		otherwise,
	});
	return { notifier, receiver, forwarded, ctx: contextOf(clock) };
}

it("pages for an on-call channel and forwards every other channel", async () => {
	const t = setup();
	await t.notifier.notify(
		{ channel: "on-call", subject: "promotion-1/prod", body: { a: 1 } },
		t.ctx,
	);
	await t.notifier.notify(
		{ channel: "ops", subject: "promotion-1/prod", body: {} },
		t.ctx,
	);
	expect(t.receiver.requests).toHaveLength(1);
	expect(t.receiver.requests[0]).toMatchObject({
		title: "promotion-1/prod",
		details: '{"a":1}',
	});
	expect(t.forwarded).toEqual(["ops"]);
});

it("treats one idempotency key as one incident and a new key as a new one", async () => {
	const t = setup();
	const send = (idempotencyKey: string, attempt: number) =>
		t.notifier.notify(
			{
				channel: "on-call",
				subject: "promotion-1/prod",
				body: { idempotencyKey, attempt },
			},
			t.ctx,
		);
	await send("one", 1);
	await send("one", 2);
	expect(t.receiver.delivered.size).toBe(1);
	await send("two", 1);
	expect(t.receiver.delivered.size).toBe(2);
});

it("clips an oversized notification instead of losing the page", async () => {
	const t = setup();
	await t.notifier.notify(
		{
			channel: "on-call",
			subject: "🚨".repeat(300),
			body: { log: "x".repeat(10_000) },
		},
		t.ctx,
	);
	expect([...(t.receiver.requests[0]?.title ?? "")]).toHaveLength(255);
	expect(t.receiver.requests[0]?.details).toHaveLength(4096);
});
