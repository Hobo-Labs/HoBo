import { type JsonValue, parseEventEnvelope } from "@hobo/core";
import { expect, it, vi } from "vitest";
import { sha256Hex } from "../../src/promotion/journal.js";
import { createIncidentDispatcher } from "../../src/telemetry/dispatcher.js";
import { createClock, createJournal } from "../journal.js";

type Options = Parameters<typeof createIncidentDispatcher>[0];
type Message = ReturnType<Options["store"]["leaseMessages"]>[number];
const signal = new AbortController().signal;

function host(count = 1) {
	const journal = createJournal(createClock(), "reconcile");
	const pages: JsonValue[] = [];
	const reviews: string[] = [];
	const queues = new Map<string, Message[]>();
	let lost = false;
	const store: Options["store"] = {
		...journal,
		leaseMessages: ({ queueName, maxMessages }) =>
			queues.get(queueName)?.slice(0, maxMessages) ?? [],
		completeMessage: (id, lease, fence, attempt) => {
			if (lost) {
				lost = false;
				return false;
			}
			if (lease !== "worker" || fence !== 1n || attempt !== 1) return false;
			for (const messages of queues.values()) {
				if (messages[0]?.messageId !== id) continue;
				messages.shift();
				return true;
			}
			return false;
		},
		async commit(request) {
			const result = await journal.commit(request);
			for (const event of result.appended) parseEventEnvelope(event);
			return {
				...result,
				effects: (request.effects ?? []).map((effect) => {
					if (effect.kind !== "outbox") throw Error("Expected escalation");
					pages.push(effect.payload);
					return {
						kind: effect.kind,
						id: String(pages.length),
						idempotencyKey: effect.idempotencyKey,
						deduped: false,
					};
				}),
			};
		},
	};
	const routes = Array.from({ length: count }, (_, i) => {
		const queueName = `queue-${i}`;
		queues.set(queueName, []);
		return {
			tenant: `tenant-${i}`,
			binding: sha256Hex(queueName),
			queueName,
			onCall: `page-${i}`,
			reviewOnce: async (event) => {
				reviews.push(event.key);
				if (event.signal === "infrastructure")
					throw Error("redact-provider-secret");
				return "accepted" as const;
			},
		} satisfies Options["routes"][number];
	});
	const worker = (registered: Options["routes"] = routes) =>
		createIncidentDispatcher({
			store,
			actor: { kind: "service", id: "sre" },
			leaseId: "worker",
			leaseFence: 1n,
			routes: registered,
		});
	function send(
		i: number,
		seq: number,
		cause = "application",
		transition = "investigate",
		incident = sha256Hex("i"),
	) {
		const route = routes[i];
		if (!route) throw Error("No route");
		const evidence = sha256Hex(String(seq));
		const key = sha256Hex(JSON.stringify([incident, evidence, transition]));
		queues.get(route.queueName)?.push({
			queueName: route.queueName,
			messageId: key,
			idempotencyKey: key,
			deliveryAttempt: 1,
			body: {
				binding: route.binding,
				incident,
				signal: cause,
				transition,
				key,
				row: { seq, evidence, observedAtMs: (seq - 1) * 60000 },
			},
		});
	}
	return {
		worker,
		send,
		reviews,
		pages,
		routes,
		loseAck: () => {
			lost = true;
		},
	};
}

it("replays a lost acknowledgement, separates causes, pages through the durable outbox and reopens with a new identity", async () => {
	const { worker, send, reviews, pages, loseAck } = host();
	send(0, 1);
	send(0, 2);
	send(0, 3, "infrastructure");
	send(0, 4, "mixed", "escalate");
	send(0, 5, "application", "verify-recovery");
	send(0, 6, "application", "investigate", sha256Hex("reopened"));
	send(0, 7, "unexpected");
	loseAck();
	for (const expected of [
		"retry",
		"duplicate",
		"duplicate",
		"unavailable",
		"escalated",
		"accepted",
		"accepted",
		"refused",
		"idle",
	]) {
		expect((await worker().dispatch(signal))[0]?.status).toBe(expected);
	}
	expect(new Set(reviews).size).toBe(4);
	expect(reviews).toHaveLength(4);
	expect(pages).toHaveLength(3);
	expect(JSON.stringify(pages)).not.toMatch(
		/redact-provider-secret|unexpected/,
	);
});

it("shares the work budget across targets and retires a target across restarts", async () => {
	const { worker, send, reviews, routes } = host(9);
	for (let i = 1; i <= 60; i++) send(0, i);
	send(8, 1);
	const first = worker();
	expect(await first.dispatch(signal)).toHaveLength(8);
	expect(await first.dispatch(signal)).toHaveLength(1);
	expect(new Set(reviews).size).toBe(2);
	const route = routes[0];
	if (!route) throw Error("No route");
	await first.retire(route.binding);
	expect((await worker().dispatch(signal))[0]?.status).toBe("stopped");
	first.close();
	expect(await first.dispatch(signal)).toEqual([]);
	expect(() => worker([route, route])).toThrow("ambiguous");
});

it("cancels an in-flight provider on shutdown and leaves its lease recoverable", async () => {
	const { worker, send, routes, pages } = host();
	send(0, 1);
	const route = routes[0];
	if (!route) throw Error("No route");
	const active = worker([
		{ ...route, reviewOnce: async () => new Promise(() => {}) },
	]);
	const running = active.dispatch(signal);
	active.close();
	expect((await running)[0]?.status).toBe("stopped");
	expect((await worker().dispatch(signal))[0]?.status).toBe("accepted");
	expect(pages).toHaveLength(0);
});

it("pages on deadline even when a provider ignores cancellation", async () => {
	const { worker, send, routes, pages } = host();
	const route = routes[0];
	if (!route) throw Error("No route");
	const active = worker([
		{ ...route, reviewOnce: async () => new Promise(() => {}) },
	]);
	send(0, 1);
	vi.useFakeTimers();
	try {
		const running = active.dispatch(signal);
		await vi.advanceTimersByTimeAsync(10000);
		expect((await running)[0]?.status).toBe("unavailable");
		expect(pages).toHaveLength(1);
		expect((await worker().dispatch(signal))[0]?.status).toBe("idle");
	} finally {
		active.close();
		vi.useRealTimers();
	}
});
