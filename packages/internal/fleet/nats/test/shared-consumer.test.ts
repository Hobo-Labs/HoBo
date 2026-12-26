import type { BusStart, Subscription } from "@hobo/fleet-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BUCKETS, STREAMS } from "../src/bus/names.js";
import { natsWire } from "../src/bus/nats-wire.js";
import { sharedConsumer } from "../src/bus/shared-consumer.js";
import { topologySpecs } from "../src/bus/topology.js";
import { createFakeServer } from "./support/fake-nats.js";

const DEVICE = "dev_1";
const STEPS = [
	"publish",
	"executor joins",
	"executor leaves",
	"dispatcher joins",
	"dispatcher leaves",
	"consumer expires",
] as const;
type Step = (typeof STEPS)[number];

type World = Readonly<{ oneWire: boolean; reconnects: boolean }>;
const DEVICE_WORLD: World = { oneWire: true, reconnects: true };

const settle = () => new Promise((resolve) => setImmediate(resolve));

function fleetServer() {
	const server = createFakeServer();
	for (const spec of topologySpecs(1)) server.addStream({ ...spec });
	const connect = () => {
		const connection = server.connect();
		return {
			connection,
			wire: natsWire(
				connection,
				{ consumerName: () => DEVICE },
				server.clients,
			),
		};
	};
	return { server, connect };
}

function allowed(steps: readonly Step[], next: Step): boolean {
	const joined = (who: string) =>
		steps.filter((step) => step === `${who} joins`).length >
		steps.filter((step) => step === `${who} leaves`).length;
	switch (next) {
		case "executor joins":
			return !joined("executor");
		case "executor leaves":
			return joined("executor");
		case "dispatcher joins":
			return !joined("dispatcher");
		case "dispatcher leaves":
			return joined("dispatcher");
		default:
			return true;
	}
}

function orders(length: number): (readonly Step[])[] {
	let all: (readonly Step[])[] = [[]];
	for (let at = 0; at < length; at += 1)
		all = all.flatMap((steps) =>
			STEPS.filter((next) => allowed(steps, next)).map((next) => [
				...steps,
				next,
			]),
		);
	return all;
}

async function heard(steps: readonly Step[], world: World) {
	const { server, connect } = fleetServer();
	const first = connect();
	const second = world.oneWire ? first : connect();
	const wires = {
		executor: { ...first, from: "start" },
		dispatcher: { ...second, from: "new" },
	} as const satisfies Record<string, { from: BusStart }>;
	const live = new Map<
		string,
		{ subscription: Subscription; got: number[]; due: number[] }
	>();
	const stored: number[] = [];
	const wrong: string[] = [];
	const check = (who: string) => {
		const reader = live.get(who);
		if (reader !== undefined && String(reader.got) !== String(reader.due))
			wrong.push(`${who} got [${reader.got}] of [${reader.due}]`);
	};
	for (const step of steps) {
		if (step === "publish") {
			await first.wire.streamPublish(
				STREAMS.offers,
				"fleet.offer.f",
				new Uint8Array([1]),
			);
			stored.push(stored.length + 1);
			for (const reader of live.values()) reader.due.push(stored.length);
		} else if (step === "consumer expires") {
			server.expireConsumers();
			if (world.reconnects)
				for (const { connection } of [first, second])
					connection.emit("reconnect");
		} else {
			const who = step.startsWith("executor") ? "executor" : "dispatcher";
			if (step.endsWith("joins")) {
				const { wire, from } = wires[who];
				const got: number[] = [];
				live.set(who, {
					got,
					due: from === "start" ? [...stored] : [],
					subscription: wire.consume(
						STREAMS.offers,
						"fleet.offer.>",
						from,
						async ({ sequence }) => {
							got.push(sequence);
						},
					),
				});
			} else {
				check(who);
				await live.get(who)?.subscription.stop();
				live.delete(who);
			}
		}
		await settle();
	}
	for (const who of live.keys()) check(who);
	return wrong;
}

async function violations(length: number, world: World): Promise<string[]> {
	const found: string[] = [];
	for (const steps of orders(length))
		for (const wrong of await heard(steps, world))
			found.push(`${steps.join(", ")}: ${wrong}`);
	return found;
}

afterEach(() => {
	vi.useRealTimers();
});

describe("the one consumer a device may have on a stream", () => {
	it("releases a consumer whose reader could not start", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const close = vi.fn(async () => undefined);
		const consumer = sharedConsumer(
			async () => ({
				after: 0,
				async read() {
					throw new Error("reader unavailable");
				},
				close,
			}),
			() => true,
			() => undefined,
			() => undefined,
		);
		const subscription = consumer.subscribe("start", async () => undefined);
		await settle();
		expect(vi.getTimerCount()).toBe(1);
		await subscription.stop();
		expect(vi.getTimerCount()).toBe(0);
		expect(close).toHaveBeenCalledTimes(1);
	});

	it.each(["ends", "throws"])(
		"resumes at the last delivery when the stream %s without a reconnect",
		async (outcome) => {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const starts: BusStart[] = [];
			const seen: number[] = [];
			const close = vi.fn(async () => undefined);
			const consumer = sharedConsumer(
				async (from) => {
					starts.push(from);
					const first = starts.length === 1;
					return {
						after: 0,
						async read() {
							return (async function* () {
								const data = new Uint8Array([1]);
								const subject = "fleet.offer.f";
								yield { subject, data, sequence: 1 };
								if (!first) yield { subject, data, sequence: 2 };
								else if (outcome === "throws") throw new Error("lost stream");
							})();
						},
						close,
					};
				},
				() => true,
				() => undefined,
				() => undefined,
			);
			const subscription = consumer.subscribe("start", async ({ sequence }) => {
				seen.push(sequence);
			});
			await settle();
			expect(seen).toEqual([1]);
			await vi.advanceTimersByTimeAsync(1_000);
			await settle();
			expect(starts).toEqual(["start", { after: 1 }]);
			expect(seen).toEqual([1, 2]);
			await subscription.stop();
			expect(close).toHaveBeenCalledTimes(2);
			expect(vi.getTimerCount()).toBe(0);
		},
	);

	it("gives each subscriber every message once and in order, in every order of joins, leaves, publishes and expiry", async () => {
		expect(orders(6)).toHaveLength(4_096);
		expect(await violations(6, DEVICE_WORLD)).toEqual([]);
	});

	it("shows the loss when each subscriber opens the consumer for itself", async () => {
		const lost = await violations(3, { ...DEVICE_WORLD, oneWire: false });
		expect(lost).toContain(
			"executor joins, dispatcher joins, publish: dispatcher got [] of [1]",
		);
	});

	it("shows the loss when an expired consumer is not opened again", async () => {
		const lost = await violations(3, { ...DEVICE_WORLD, reconnects: false });
		expect(lost).toContain(
			"executor joins, consumer expires, publish: executor got [] of [1]",
		);
	});

	it("answers snapshots taken at once in full", async () => {
		const { connect } = fleetServer();
		const { wire } = connect();
		await wire.kvPut(BUCKETS.observations, "a.a", new Uint8Array([1]));
		const reads = await Promise.all(
			Array.from({ length: 6 }, () =>
				wire.kvEntries(BUCKETS.observations, "", 10),
			),
		);
		expect(reads.map(({ entries }) => entries.length)).toEqual([
			1, 1, 1, 1, 1, 1,
		]);
	});

	it("tries again when the consumer cannot be opened, until the subscriber leaves", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const server = createFakeServer();
		const wire = natsWire(
			server.connect(),
			{ consumerName: () => DEVICE },
			server.clients,
		);
		const seen: number[] = [];
		const subscription = wire.consume(
			STREAMS.offers,
			"fleet.offer.>",
			"start",
			async ({ sequence }) => {
				seen.push(sequence);
			},
		);
		await settle();
		expect(vi.getTimerCount()).toBe(1);
		for (const spec of topologySpecs(1)) server.addStream({ ...spec });
		await wire.streamPublish(
			STREAMS.offers,
			"fleet.offer.f",
			new Uint8Array([1]),
		);
		await vi.advanceTimersByTimeAsync(1_000);
		await settle();
		expect(seen).toEqual([1]);
		await subscription.stop();
		expect(vi.getTimerCount()).toBe(0);
	});

	it("refuses a second filter on the same consumer", async () => {
		const { connect } = fleetServer();
		const { wire } = connect();
		const ignore = async () => undefined;
		const first = wire.consume(STREAMS.events, "fleet.event.>", "new", ignore);
		expect(() =>
			wire.consume(STREAMS.events, "fleet.event.a.>", "new", ignore),
		).toThrow("already reads fleet.event.>");
		await first.stop();
		await wire.consume(STREAMS.events, "fleet.event.a.>", "new", ignore).stop();
	});

	it("ignores a failure of a subscriber that has left", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const { connect } = fleetServer();
		const { wire } = connect();
		let fail: () => void = () => undefined;
		const subscription = wire.consume(
			STREAMS.offers,
			"fleet.offer.>",
			"start",
			() =>
				new Promise((_resolve, reject) => {
					fail = () => reject(new Error("too late"));
				}),
		);
		await settle();
		await wire.streamPublish(
			STREAMS.offers,
			"fleet.offer.f",
			new Uint8Array([1]),
		);
		await settle();
		const stopping = subscription.stop();
		fail();
		await stopping;
		expect(vi.getTimerCount()).toBe(0);
	});

	it.each([
		{ failing: { 2: 1 }, heard: [1, 2, 3], skips: [] },
		{ failing: { 2: 4 }, heard: [1, 2, 3], skips: [] },
		{ failing: { 2: 4, 3: 4 }, heard: [1, 2, 3], skips: [] },
		{ failing: { 2: 9 }, heard: [1, 3], skips: [2] },
	])(
		"delivers failed messages again in order, holding up nobody else: $failing",
		async ({ failing, heard: expected, skips }) => {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const { server } = fleetServer();
			const skipped: number[] = [];
			const wire = natsWire(
				server.connect(),
				{
					consumerName: () => DEVICE,
					onSkipped: ({ sequence }) => skipped.push(sequence),
				},
				server.clients,
			);
			const seen: number[] = [];
			const other: number[] = [];
			const left = new Map(
				Object.entries(failing).map(([sequence, times]) => [
					Number(sequence),
					times,
				]),
			);
			const read = (handler: (sequence: number) => void) =>
				wire.consume(
					STREAMS.offers,
					"fleet.offer.>",
					"start",
					async ({ sequence }) => handler(sequence),
				);
			const first = read((sequence) => {
				const times = left.get(sequence) ?? 0;
				left.set(sequence, times - 1);
				if (times > 0) throw new Error("the registry did not answer");
				seen.push(sequence);
			});
			const second = read((sequence) => {
				other.push(sequence);
			});
			await settle();
			for (let sent = 0; sent < 3; sent += 1)
				await wire.streamPublish(
					STREAMS.offers,
					"fleet.offer.f",
					new Uint8Array([1]),
				);
			await settle();
			expect({ seen, other }).toEqual({ seen: [1], other: [1, 2, 3] });
			for (let again = 0; again < 10; again += 1) {
				await vi.advanceTimersByTimeAsync(1_000);
				await settle();
			}
			expect({ seen, other, skipped }).toEqual({
				seen: expected,
				other: [1, 2, 3],
				skipped: skips,
			});
			await first.stop();
			await second.stop();
			expect(vi.getTimerCount()).toBe(0);
		},
	);
});
