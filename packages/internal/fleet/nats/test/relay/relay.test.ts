import { randomBytes } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { create, toBinary } from "@bufbuild/protobuf";
import { constantTimeEqual } from "@hobo/core/constant-time";
import {
	type DeviceKeys,
	type FleetBus,
	type FleetStream,
	type MemberId,
	SESSION_GRANT_CONTEXT,
	SessionGrantSchema,
	SessionPurpose,
	type SignedEnvelope,
	SignedEnvelopeSchema,
	type Subscription,
} from "@hobo/fleet-core";
import { createMemoryKeyStore } from "@hobo/fleet-core/keys";
import {
	createMemoryBus,
	runTransportConformance,
} from "@hobo/fleet-core/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBusRelayTransport } from "../../src/relay/index.js";
import { createRelayTransport } from "../../src/relay/transport.js";
import {
	decodeRelayMessage,
	encodeRelayMessage,
	RELAY_MESSAGE,
	relayIdentity,
} from "../../src/relay/wire.js";

runTransportConformance(async () => {
	const bus = createMemoryBus(Date.now);
	return [
		createRelayTransport(() => bus, { handshakeTimeoutMs: 2_000 }),
		createRelayTransport(() => bus, { handshakeTimeoutMs: 2_000 }),
	] as const;
});

const REGISTRATION_MS = 20;

function lateRegisteringLink(server: FleetBus) {
	let registered: Promise<unknown> = Promise.resolve();
	let connected = true;
	const live: Promise<Subscription>[] = [];
	const bus: FleetBus = {
		...server,
		relay: {
			async send(to, sessionId, frame) {
				await registered;
				if (!connected) throw new Error("the connection is gone");
				await server.relay.send(to, sessionId, frame);
			},
			subscribe(self, handler) {
				const subscription = new Promise((resolve) => {
					setTimeout(resolve, REGISTRATION_MS);
				}).then(() =>
					connected
						? server.relay.subscribe(self, handler)
						: { stop: async () => undefined },
				);
				registered = subscription;
				live.push(subscription);
				return { stop: async () => (await subscription).stop() };
			},
		},
	};
	return {
		bus,
		async disconnect() {
			connected = false;
			for (const subscription of live) await (await subscription).stop();
		},
	};
}

type SentFrame = { to: MemberId; sessionId: string; frame: Uint8Array };

function recordingBus() {
	const inner = createMemoryBus(Date.now);
	const sent: SentFrame[] = [];
	const bus: FleetBus = {
		...inner,
		relay: {
			async send(to, sessionId, frame) {
				sent.push({ to, sessionId, frame: frame.slice() });
				await inner.relay.send(to, sessionId, frame);
			},
			subscribe: (self, handler) => inner.relay.subscribe(self, handler),
		},
	};
	return { bus, sent };
}

async function deviceKeys(): Promise<DeviceKeys> {
	return createMemoryKeyStore().open();
}

async function grantBetween(
	initiator: Readonly<{ keys: DeviceKeys; identity: string }>,
	acceptor: Readonly<{ keys: DeviceKeys; identity: string }>,
	sessionId = `ses_${randomBytes(8).toString("hex")}`,
): Promise<SignedEnvelope> {
	const now = Date.now();
	const grant = create(SessionGrantSchema, {
		sessionId,
		tenant: "relay-test",
		initiator: {
			memberId: initiator.keys.memberId,
			transportIdentity: initiator.identity,
			sealPublicKey: initiator.keys.sealPublicKey,
		},
		acceptor: {
			memberId: acceptor.keys.memberId,
			transportIdentity: acceptor.identity,
			sealPublicKey: acceptor.keys.sealPublicKey,
		},
		purpose: SessionPurpose.BLOB,
		issuedAt: new Date(now).toISOString(),
		expiresAt: new Date(now + 60_000).toISOString(),
	});
	return create(SignedEnvelopeSchema, {
		context: SESSION_GRANT_CONTEXT,
		keyId: "test#1",
		payload: toBinary(SessionGrantSchema, grant),
		signature: randomBytes(64),
	});
}

async function readBytes(stream: FleetStream, count: number) {
	const parts: Uint8Array[] = [];
	let got = 0;
	for await (const chunk of stream.read()) {
		parts.push(chunk);
		got += chunk.length;
		if (got >= count) break;
	}
	return Buffer.concat(parts);
}

async function startedPair(bus: () => FleetBus | undefined) {
	const first = createRelayTransport(bus, { handshakeTimeoutMs: 1_000 });
	const second = createRelayTransport(bus, { handshakeTimeoutMs: 1_000 });
	const firstKeys = await deviceKeys();
	const secondKeys = await deviceKeys();
	const initiator = {
		transport: first,
		keys: firstKeys,
		identity: (await first.start(firstKeys)).transportIdentity,
	};
	const acceptor = {
		transport: second,
		keys: secondKeys,
		identity: (await second.start(secondKeys)).transportIdentity,
	};
	return { initiator, acceptor };
}

describe("the bus-relay transport", () => {
	it("is a bus-relay transport whose identity is bound to the SEAL key", async () => {
		const transport = createBusRelayTransport(() => undefined);
		expect(transport.kind).toBe("bus-relay");
		const keys = await deviceKeys();
		const { transportIdentity } = await transport.start(keys);
		expect(transportIdentity).toBe(relayIdentity(keys.sealPublicKey));
		await transport.stop();
	});

	it("is reachable once started, on a server that registers subscriptions late", async () => {
		const server = createMemoryBus(Date.now);
		const buses = [
			lateRegisteringLink(server).bus,
			lateRegisteringLink(server).bus,
		];
		const [first, second] = buses.map((bus) =>
			createRelayTransport(() => bus, { handshakeTimeoutMs: 1_000 }),
		);
		if (first === undefined || second === undefined)
			throw new Error("expected two transports");
		const firstKeys = await deviceKeys();
		const secondKeys = await deviceKeys();
		const { transportIdentity: from } = await first.start(firstKeys);
		const { transportIdentity: to } = await second.start(secondKeys);
		second.accept(
			async () => true,
			async () => undefined,
		);
		const outcome = await first.dial({
			grant: await grantBetween(
				{ keys: firstKeys, identity: from },
				{ keys: secondKeys, identity: to },
			),
			signal: new AbortController().signal,
		});
		expect(outcome).toMatchObject({ ok: true });
		await first.stop();
		await second.stop();
	});

	it("waits for the replacement bus when the route changes during startup", async () => {
		const first = Promise.withResolvers<void>();
		const second = Promise.withResolvers<void>();
		const sending = Promise.withResolvers<void>();
		const inner = createMemoryBus(Date.now);
		const connection = (send: () => Promise<void>): FleetBus => ({
			...inner,
			relay: {
				send,
				subscribe: (self, handler) => inner.relay.subscribe(self, handler),
			},
		});
		let current = connection(() => first.promise);
		const transport = createRelayTransport(() => current);
		const starting = transport.start(await deviceKeys());
		current = connection(() => {
			sending.resolve();
			return second.promise;
		});
		first.resolve();
		try {
			expect(
				await Promise.race([
					sending.promise.then(() => "flush"),
					starting.then(() => "started"),
				]),
			).toBe("flush");
			await pause(0);
			expect(await Promise.race([starting, Promise.resolve("waiting")])).toBe(
				"waiting",
			);
		} finally {
			second.resolve();
			await starting;
			await transport.stop();
		}
	});

	it("releases a pending start when the transport stops", async () => {
		const pending = Promise.withResolvers<void>();
		const inner = createMemoryBus(Date.now);
		const bus: FleetBus = {
			...inner,
			relay: {
				send: () => pending.promise,
				subscribe: (self, handler) => inner.relay.subscribe(self, handler),
			},
		};
		const transport = createRelayTransport(() => bus);
		const starting = transport.start(await deviceKeys());
		await transport.stop();
		try {
			await pause(0);
			expect(
				await Promise.race([starting, Promise.resolve("waiting")]),
			).not.toBe("waiting");
		} finally {
			pending.resolve();
			await starting;
		}
	});

	it("starts while its bus cannot send", async () => {
		const inner = createMemoryBus(Date.now);
		const bus: FleetBus = {
			...inner,
			relay: {
				send: () => new Promise(() => undefined),
				subscribe: (self, handler) => inner.relay.subscribe(self, handler),
			},
		};
		const transport = createRelayTransport(() => bus, {
			handshakeTimeoutMs: 20,
		});
		const keys = await deviceKeys();
		expect((await transport.start(keys)).transportIdentity).toBe(
			relayIdentity(keys.sealPublicKey),
		);
		await transport.stop();
	});

	it("fails a dial `unavailable` while the agent has no bus", async () => {
		let current: FleetBus | undefined;
		const { initiator, acceptor } = await startedPair(() => current);
		const grant = await grantBetween(initiator, acceptor);
		const outcome = await initiator.transport.dial({
			grant,
			signal: new AbortController().signal,
		});
		expect(outcome.ok).toBe(false);
		if (!outcome.ok) expect(outcome.error.code).toBe("unavailable");
		current = createMemoryBus(Date.now);
		acceptor.transport.accept(
			async () => true,
			async (stream) => {
				await stream.write(new Uint8Array([7]));
			},
		);
		const later = await initiator.transport.dial({
			grant,
			signal: new AbortController().signal,
		});
		expect(later.ok).toBe(true);
		if (later.ok) {
			expect([...(await readBytes(later.value, 1))]).toEqual([7]);
			await later.value.close();
		}
		await initiator.transport.stop();
		await acceptor.transport.stop();
	});

	it("puts only ciphertext on the bus, one relay session per dial", async () => {
		const { bus, sent } = recordingBus();
		const { initiator, acceptor } = await startedPair(() => bus);
		sent.length = 0;
		const secret = Buffer.from("plaintext-marker-".repeat(64));
		acceptor.transport.accept(
			async () => true,
			async (stream) => {
				const got = await readBytes(stream, secret.length);
				await stream.write(got);
			},
		);
		const grant = await grantBetween(initiator, acceptor);
		for (let round = 0; round < 2; round += 1) {
			const outcome = await initiator.transport.dial({
				grant,
				signal: new AbortController().signal,
			});
			expect(outcome.ok).toBe(true);
			if (!outcome.ok) return;
			await outcome.value.write(secret);
			expect(
				constantTimeEqual(
					await readBytes(outcome.value, secret.length),
					secret,
				),
			).toBe(true);
			await outcome.value.close();
		}
		const marker = Buffer.from("plaintext-marker-");
		expect(
			sent.some((entry) => Buffer.from(entry.frame).includes(marker)),
		).toBe(false);
		const sessions = new Set(sent.map((entry) => entry.sessionId));
		expect(sessions.size).toBe(2);
		for (const session of sessions) expect(session).toMatch(/^[0-9a-f]{32}$/u);
		expect(
			sent.every(
				(entry) =>
					entry.to === initiator.keys.memberId ||
					entry.to === acceptor.keys.memberId,
			),
		).toBe(true);
		await initiator.transport.stop();
		await acceptor.transport.stop();
	});

	it("fails authentication on a forged frame", async () => {
		const { bus, sent } = recordingBus();
		const { initiator, acceptor } = await startedPair(() => bus);
		sent.length = 0;
		let failure: Error | undefined;
		let received = 0;
		acceptor.transport.accept(
			async () => true,
			async (stream) => {
				try {
					for await (const chunk of stream.read()) received += chunk.length;
				} catch (error) {
					failure = error instanceof Error ? error : new Error("failed");
				}
			},
		);
		const outcome = await initiator.transport.dial({
			grant: await grantBetween(initiator, acceptor),
			signal: new AbortController().signal,
		});
		expect(outcome.ok).toBe(true);
		if (!outcome.ok) return;
		const session = sent[0]?.sessionId ?? "";
		const forged = Buffer.alloc(4 + 32);
		forged.writeUInt32BE(32, 0);
		randomBytes(32).copy(forged, 4);
		await bus.relay.send(
			acceptor.keys.memberId,
			session,
			encodeRelayMessage({ type: RELAY_MESSAGE.DATA, payload: forged }),
		);
		await expect
			.poll(() => failure?.message, { timeout: 5_000 })
			.toMatch(/authentication/u);
		expect(received).toBe(0);
		await outcome.value.close();
		await initiator.transport.stop();
		await acceptor.transport.stop();
	});

	it("refuses a grant naming another acceptor without asking authorise", async () => {
		const bus = createMemoryBus(Date.now);
		const { initiator, acceptor } = await startedPair(() => bus);
		const stranger = await deviceKeys();
		let asked = 0;
		let handled = 0;
		acceptor.transport.accept(
			async () => {
				asked += 1;
				return true;
			},
			async () => {
				handled += 1;
			},
		);
		const grant = await grantBetween(initiator, {
			keys: { ...acceptor.keys, sealPublicKey: stranger.sealPublicKey },
			identity: acceptor.identity,
		});
		const outcome = await initiator.transport.dial({
			grant,
			signal: new AbortController().signal,
		});
		expect(outcome.ok).toBe(false);
		if (!outcome.ok) expect(outcome.error.code).toBe("session-denied");
		expect(asked).toBe(0);
		expect(handled).toBe(0);
		await initiator.transport.stop();
		await acceptor.transport.stop();
	});

	it("answers a refusal as `session-denied` and an unreachable acceptor as `unavailable`", async () => {
		const bus = createMemoryBus(Date.now);
		const { initiator, acceptor } = await startedPair(() => bus);
		const grant = await grantBetween(initiator, acceptor);
		const absent = await deviceKeys();
		const nobody = await initiator.transport.dial({
			grant: await grantBetween(initiator, {
				keys: absent,
				identity: relayIdentity(absent.sealPublicKey),
			}),
			signal: new AbortController().signal,
		});
		expect(nobody.ok).toBe(false);
		if (!nobody.ok) expect(nobody.error.code).toBe("unavailable");
		const idle = await initiator.transport.dial({
			grant,
			signal: new AbortController().signal,
		});
		expect(idle.ok).toBe(false);
		if (!idle.ok) expect(idle.error.code).toBe("session-denied");
		const subscription = acceptor.transport.accept(
			async () => false,
			async () => undefined,
		);
		const refused = await initiator.transport.dial({
			grant,
			signal: new AbortController().signal,
		});
		expect(refused.ok).toBe(false);
		if (!refused.ok) expect(refused.error.code).toBe("session-denied");
		await subscription.stop();
		await initiator.transport.stop();
		await acceptor.transport.stop();
	});

	it("fails a dial whose grant does not decode as `invalid-request`", async () => {
		const bus = createMemoryBus(Date.now);
		const { initiator } = await startedPair(() => bus);
		const outcome = await initiator.transport.dial({
			grant: create(SignedEnvelopeSchema, {
				context: SESSION_GRANT_CONTEXT,
				payload: new Uint8Array([0xff, 0xff, 0xff]),
			}),
			signal: new AbortController().signal,
		});
		expect(outcome.ok).toBe(false);
		if (!outcome.ok) expect(outcome.error.code).toBe("invalid-request");
		await initiator.transport.stop();
	});

	it("fails a dial before start", async () => {
		const bus = createMemoryBus(Date.now);
		const transport = createRelayTransport(() => bus);
		const keys = await deviceKeys();
		const outcome = await transport.dial({
			grant: await grantBetween(
				{ keys, identity: relayIdentity(keys.sealPublicKey) },
				{ keys, identity: relayIdentity(keys.sealPublicKey) },
			),
			signal: new AbortController().signal,
		});
		expect(outcome.ok).toBe(false);
		if (!outcome.ok) expect(outcome.error.code).toBe("unavailable");
	});
});

const DEVICE_STEPS = [
	"start",
	"connect",
	"accept",
	"disconnect",
	"reconnect",
] as const;
type DeviceStep = (typeof DEVICE_STEPS)[number];
type Step = DeviceStep | "dial";
const PRECEDES: readonly (readonly [DeviceStep, DeviceStep])[] = [
	["start", "accept"],
	["connect", "disconnect"],
	["disconnect", "reconnect"],
];
const HANDSHAKE_MS = 15_000;
const SESSION_REPEAT_MS = 5_000;

function deviceOrders(
	taken: readonly DeviceStep[] = [],
): readonly (readonly DeviceStep[])[] {
	if (taken.length === DEVICE_STEPS.length) return [taken];
	return DEVICE_STEPS.filter(
		(step) =>
			!taken.includes(step) &&
			PRECEDES.every(([first, then]) => then !== step || taken.includes(first)),
	).flatMap((step) => deviceOrders([...taken, step]));
}

function dialOrders(): readonly (readonly Step[])[] {
	return deviceOrders().flatMap((order) =>
		Array.from({ length: order.length + 1 }, (_, at): readonly Step[] => [
			...order.slice(0, at),
			"dial",
			...order.slice(at),
		]),
	);
}

type SendOver = (
	send: FleetBus["relay"]["send"],
	...message: Parameters<FleetBus["relay"]["send"]>
) => Promise<void>;

const everyMessage: SendOver = (send, ...message) => send(...message);

function openingsSentOnce(): SendOver {
	const opened = new Set<string>();
	return async (send, to, sessionId, frame) => {
		if (frame[0] === RELAY_MESSAGE.OPEN) {
			if (opened.has(sessionId)) return;
			opened.add(sessionId);
		}
		await send(to, sessionId, frame);
	};
}

function openingsRepeatedLate(): SendOver {
	return async (send, to, sessionId, frame) => {
		await send(to, sessionId, frame);
		if (frame[0] === RELAY_MESSAGE.OPEN)
			setTimeout(
				() => void send(to, sessionId, frame).catch(() => undefined),
				SESSION_REPEAT_MS,
			);
	};
}

async function dialInOrder(
	steps: readonly Step[],
	gapMs: number,
	sendOver: SendOver = everyMessage,
) {
	const server = createMemoryBus(Date.now);
	const dialler = lateRegisteringLink(server).bus;
	const initiatorKeys = await deviceKeys();
	const acceptorKeys = await deviceKeys();
	const diallerBus: FleetBus = {
		...dialler,
		relay: {
			send: (...message) => sendOver(dialler.relay.send, ...message),
			subscribe: dialler.relay.subscribe,
		},
	};
	const initiator = createRelayTransport(() => diallerBus);
	let link: ReturnType<typeof lateRegisteringLink> | undefined;
	const acceptor = createRelayTransport(() => link?.bus);
	let handled = 0;
	const grant = await grantBetween(
		{
			keys: initiatorKeys,
			identity: relayIdentity(initiatorKeys.sealPublicKey),
		},
		{ keys: acceptorKeys, identity: relayIdentity(acceptorKeys.sealPublicKey) },
	);
	const starting = initiator.start(initiatorKeys);
	await vi.advanceTimersByTimeAsync(2 * REGISTRATION_MS);
	await starting;
	let outcome: Awaited<ReturnType<typeof initiator.dial>> | undefined;
	const run = {
		start: () => void acceptor.start(acceptorKeys),
		connect: () => {
			link = lateRegisteringLink(server);
		},
		accept: () => {
			acceptor.accept(
				async () => true,
				async () => {
					handled += 1;
				},
			);
		},
		disconnect: () => {
			void link?.disconnect();
			link = undefined;
		},
		reconnect: () => {
			link = lateRegisteringLink(server);
		},
		dial: () =>
			void initiator
				.dial({ grant, signal: new AbortController().signal })
				.then((settled) => {
					outcome = settled;
				}),
	} satisfies Readonly<Record<Step, () => void>>;
	for (const step of steps) {
		run[step]();
		await vi.advanceTimersByTimeAsync(gapMs);
	}
	await vi.advanceTimersByTimeAsync(HANDSHAKE_MS);
	const settled = outcome;
	await vi.advanceTimersByTimeAsync(SESSION_REPEAT_MS);
	await initiator.stop();
	await acceptor.stop();
	const answer =
		settled === undefined
			? "unsettled"
			: settled.ok
				? "delivered"
				: settled.error.code;
	return `${answer}, handled ${handled}`;
}

describe("a relay dial in every order of start, bus arrival, accept, disconnect and reconnect", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	const answersOver = async (makeSendOver?: () => SendOver) => {
		vi.useFakeTimers();
		const answers = new Map<string, string>();
		for (const steps of dialOrders())
			for (const gapMs of [0, 5, 150])
				answers.set(
					`${steps.join(" ")} every ${gapMs} ms`,
					await dialInOrder(steps, gapMs, makeSendOver?.()),
				);
		return answers;
	};
	const wrongAnswers = (answers: ReadonlyMap<string, string>) =>
		[...answers].filter(([order, answer]) => {
			const refusedBeforeAccept =
				order.indexOf("dial") < order.indexOf("accept") &&
				answer === "session-denied, handled 0";
			return answer !== "delivered, handled 1" && !refusedBeforeAccept;
		});

	it("delivers it once, or says the device refused it before it accepted", async () => {
		const answers = await answersOver();
		expect(answers.size).toBe(180);
		expect(wrongAnswers(answers)).toEqual([]);
	});

	it("starts no second session when an opening arrives again after the first ended", async () => {
		expect(
			wrongAnswers(await answersOver(() => openingsRepeatedLate())),
		).toEqual([]);
	});

	it("would lose dials if the opening were sent once", async () => {
		const wrong = wrongAnswers(await answersOver(() => openingsSentOnce()));
		expect(wrong).not.toEqual([]);
		expect(new Set(wrong.map(([, answer]) => answer))).toEqual(
			new Set(["unavailable, handled 0"]),
		);
	});

	it("fails `unavailable` at its deadline when the device never comes back", async () => {
		vi.useFakeTimers();
		expect(
			await dialInOrder(
				["start", "connect", "accept", "disconnect", "dial"],
				0,
			),
		).toBe("unavailable, handled 0");
	});
});

describe("the relay wire", () => {
	it("round-trips every message type", () => {
		const grant = new Uint8Array([1, 2, 3]);
		const proof = new Uint8Array([4, 5]);
		const messages = [
			{ type: RELAY_MESSAGE.OPEN, from: "mem_abc", proof, grant } as const,
			{ type: RELAY_MESSAGE.DATA, payload: new Uint8Array([9, 8]) } as const,
			{ type: RELAY_MESSAGE.CREDIT, bytes: 65_536 } as const,
			{ type: RELAY_MESSAGE.END } as const,
			{ type: RELAY_MESSAGE.RESET } as const,
		];
		for (const message of messages)
			expect(decodeRelayMessage(encodeRelayMessage(message))).toEqual(message);
	});

	it("rejects malformed messages", () => {
		for (const bytes of [
			new Uint8Array([]),
			new Uint8Array([0]),
			new Uint8Array([99]),
			new Uint8Array([RELAY_MESSAGE.OPEN]),
			new Uint8Array([RELAY_MESSAGE.OPEN, 200, 1]),
			new Uint8Array([RELAY_MESSAGE.OPEN, 1, 97]),
			new Uint8Array([RELAY_MESSAGE.OPEN, 1, 97, 0]),
			new Uint8Array([RELAY_MESSAGE.OPEN, 1, 97, 2, 1]),
			new Uint8Array([RELAY_MESSAGE.CREDIT, 1, 2]),
			new Uint8Array([RELAY_MESSAGE.END, 1]),
		])
			expect(decodeRelayMessage(bytes)).toBeUndefined();
	});
});
