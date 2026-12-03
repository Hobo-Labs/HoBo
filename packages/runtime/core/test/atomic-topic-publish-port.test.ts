import { durableMessagingOperation } from "@hobo/core";
import { describe, expect, it } from "vitest";
import { bindle } from "../../../bindles/core/src/bindle.js";
import type { AtomicTopicStore } from "../src/atomic-topic-journal.js";
import {
	createAtomicTopicPublishPort,
	inspectAtomicTopicPublishPort,
} from "../src/atomic-topic-publish-port.js";
import {
	createBindleTopicWitHost,
	createDurableMessagingLifecycle,
	createDurableMessagingLimitsGrant,
} from "../src/durable-messaging-host.js";

function fixture(topic = "orders") {
	let revision = 0;
	let bytes: Uint8Array | undefined;
	let loseReply = false;
	let allowed = true;
	const store: AtomicTopicStore = {
		async load() {
			return bytes === undefined
				? { status: "missing" }
				: { status: "available", revision, bytes: bytes.slice() };
		},
		async compareAndSwap(expected, value) {
			if (revision !== expected) return { status: "unknown" };
			bytes = value.slice();
			revision++;
			if (loseReply) {
				loseReply = false;
				return { status: "unknown" };
			}
			return { status: "committed" };
		},
	};
	const port = createAtomicTopicPublishPort({
		store,
		scope: { tenant: "tenant", instance: "app" },
		semanticDigest: `sha256:${"a".repeat(64)}`,
		topic,
		now: () => 1_000,
		authorize: () => allowed,
	});
	return {
		port,
		store,
		lose: () => {
			loseReply = true;
		},
		revoke: () => {
			allowed = false;
		},
	};
}
const message = {
	id: "m1",
	subject: "created",
	payload: new Uint8Array([0, 255]),
	attributes: [{ key: "kind", value: "order" }],
};
const op = (n: string) =>
	durableMessagingOperation(10_000, n.padStart(16, "0"));

describe("atomic topic publish port", () => {
	it("persists and replays a publish after its response is lost", async () => {
		const f = fixture();
		expect(inspectAtomicTopicPublishPort(f.port)?.store).toBe(f.store);
		expect(inspectAtomicTopicPublishPort({ ...f.port })).toBeUndefined();
		expect(
			await f.port.ensureTopic({ operation: op("1"), topic: "orders" }),
		).toEqual({ status: "committed", value: { topic: "orders" } });
		f.lose();
		const input = { operation: op("2"), topic: "orders", message };
		expect(await f.port.publish(input)).toEqual({
			status: "unknown",
			operation: input.operation,
		});
		expect(await f.port.publish(input)).toEqual({
			status: "committed",
			value: { messageId: "m1", sequence: 1 },
		});
		expect(
			await f.port.publish({
				...input,
				message: { ...message, subject: "changed" },
			}),
		).toEqual({
			status: "rejected",
			code: "operation-conflict",
		});
		expect(
			await f.port.publish({
				...input,
				operation: op("3"),
				topic: "elsewhere",
			}),
		).toEqual({ status: "unknown", operation: op("3") });
		const other = createAtomicTopicPublishPort({
			store: f.store,
			scope: { tenant: "tenant", instance: "app" },
			semanticDigest: `sha256:${"a".repeat(64)}`,
			topic: "elsewhere",
			now: () => 1_000,
			authorize: () => true,
		});
		expect(
			await other.publish({ ...input, operation: op("4"), topic: "elsewhere" }),
		).toEqual({ status: "unknown", operation: op("4") });
		f.revoke();
		expect(await f.port.publish(input)).toEqual({
			status: "unknown",
			operation: input.operation,
		});
	});
	it("routes an explicitly bound topic through the portable application host", async () => {
		const f = fixture("tenant.orders");
		await f.port.ensureTopic({ operation: op("1"), topic: "tenant.orders" });
		const definition = bindle("shop", (b) => {
			const orders = b.topic().allow("publish");
			return {
				orders,
				web: b.web(() => () => new Response("ok")).dependsOn(orders),
			};
		});
		const app = createBindleTopicWitHost(
			f.port,
			{
				bindleName: definition.name,
				applicationName: "web",
				resources: definition.resources,
				edges: definition.edges,
				bindings: [
					{ resourceName: "orders", topic: "tenant.orders", subscriptions: [] },
				],
			},
			{
				lifecycle: createDurableMessagingLifecycle(),
				limitsGrant: createDurableMessagingLimitsGrant(),
				verify: (claim) => claim.port === f.port,
			},
		);
		expect(
			await app.topic("orders").publish({
				operation: { id: op("2").id, expiresAtMs: 10_000n },
				message,
			}),
		).toMatchObject({
			tag: "committed",
			val: { messageId: "m1", sequence: 1n },
		});
		expect(() => app.topic("other")).toThrow();
	});
	it("returns unknown for malformed input and explicitly rejects unsupported capabilities", async () => {
		const f = fixture();
		const input = {
			operation: op("2"),
			topic: "orders",
			message: { ...message, payload: new Uint8Array(8_193) },
		};
		expect(await f.port.publish(input)).toEqual({
			status: "unknown",
			operation: input.operation,
		});
		expect(
			await f.port.publish({
				...input,
				operation: { id: "invalid", expiresAtMs: 10_000 },
			}),
		).toEqual({ status: "rejected", code: "invalid-argument" });
		expect(await f.port.events({ afterSequence: 0, limit: 1 })).toEqual({
			status: "rejected",
			code: "unsupported",
		});
	});
});
