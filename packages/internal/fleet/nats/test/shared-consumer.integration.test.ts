import type { SignedEnvelope } from "@hobo/fleet-core";
import { parseFleetId, Role } from "@hobo/fleet-core";
import { jetstreamManager } from "@nats-io/jetstream";
import { credsAuthenticator } from "@nats-io/transport-node";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { open } from "../src/bus/connection.js";
import { STREAMS } from "../src/bus/names.js";
import { natsWire } from "../src/bus/nats-wire.js";
import { type Integration, startIntegration } from "./support/integration.js";
import {
	SKIP_INTEGRATION,
	startNats,
	type TestNats,
} from "./support/nats-server.js";

const OFFERS = 20;
const ROUNDS = 2;

describe.skipIf(SKIP_INTEGRATION)("one device reading a stream twice", () => {
	let nats: TestNats | undefined;
	let fleet: Integration | undefined;
	beforeAll(async () => {
		nats = await startNats();
		fleet = await startIntegration(nats);
	}, 60_000);
	afterAll(async () => {
		await fleet?.close();
		await nats?.stop();
	});

	it("gives every offer to the dispatcher and to the executor of the device", async () => {
		if (fleet === undefined) throw new Error("nats-server did not start");
		const keys = await fleet.device([Role.DISPATCHER, Role.EXECUTOR]);
		const bus = await fleet.connect(keys);
		for (let round = 0; round < ROUNDS; round += 1) {
			const id = parseFleetId(`round-${round}`);
			const executor: number[] = [];
			const dispatcher: number[] = [];
			const into =
				(seen: number[]) =>
				async (_offer: SignedEnvelope, sequence: number) => {
					seen.push(sequence);
				};
			const first = bus.offers.subscribe([id], "start", into(executor));
			const second = bus.offers.subscribe([id], "new", into(dispatcher));
			await new Promise((resolve) => setTimeout(resolve, 500));
			const envelope = await fleet.tenant.ticket(keys);
			for (let sent = 0; sent < OFFERS; sent += 1)
				await bus.offers.publish(envelope, id);
			await new Promise((resolve) => setTimeout(resolve, 500));
			await first.stop();
			await second.stop();
			expect({
				round,
				executor: executor.length,
				dispatcher: dispatcher.length,
			}).toEqual({ round, executor: OFFERS, dispatcher: OFFERS });
		}
	}, 60_000);

	it("resumes after the server dropped the consumer while the device was away", async () => {
		if (nats === undefined) throw new Error("nats-server did not start");
		const connection = await open({
			servers: [nats.url],
			authenticator: credsAuthenticator(
				new TextEncoder().encode(nats.provisioned.staticCredentials.authority),
			),
			name: "hobo-fleet-away",
			persistent: true,
		});
		const wire = natsWire(connection, { consumerName: () => "away" });
		const seen: string[] = [];
		const publish = (subject: string) =>
			wire.streamPublish(STREAMS.orders, subject, new Uint8Array([1]));
		const subscription = wire.consume(
			STREAMS.orders,
			"fleet.order.>",
			"new",
			async ({ subject }) => {
				seen.push(subject);
			},
		);
		await new Promise((resolve) => setTimeout(resolve, 300));
		await publish("fleet.order.before");
		await expect.poll(() => seen).toEqual(["fleet.order.before"]);
		const manager = await jetstreamManager(connection, { checkAPI: false });
		await manager.consumers.delete(STREAMS.orders, "away");
		await publish("fleet.order.meanwhile");
		await connection.reconnect();
		await expect
			.poll(() => seen, { timeout: 10_000 })
			.toEqual(["fleet.order.before", "fleet.order.meanwhile"]);
		await subscription.stop();
		await wire.close();
	}, 60_000);

	it("answers every one of several board reads at once in full", async () => {
		if (fleet === undefined) throw new Error("nats-server did not start");
		const keys = await fleet.device([Role.EXECUTOR]);
		const bus = await fleet.connect(keys);
		const envelope = await fleet.tenant.ticket(keys);
		await bus.observations.publish(envelope, keys.memberId, keys.memberId);
		const reads = await Promise.allSettled(
			Array.from({ length: 6 }, () => bus.observations.read(100)),
		);
		expect(
			reads.map((read) =>
				read.status === "fulfilled"
					? read.value.observations.length
					: String(read.reason),
			),
		).toEqual([1, 1, 1, 1, 1, 1]);
	}, 60_000);
});
