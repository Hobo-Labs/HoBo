import {
	DURABLE_MESSAGING_LIMITS,
	type DurableMessaging,
	durableMessagingOperation,
} from "@hobo/core";
import { describe, expect, it } from "vitest";
import { scopeAwsTopic } from "../src/aws-scoped-topic.js";

function fixture(publish: DurableMessaging["publish"]): DurableMessaging {
	const unsupported = async () => ({
		status: "rejected" as const,
		code: "unsupported" as const,
	});
	return {
		limits: DURABLE_MESSAGING_LIMITS,
		ensureTopic: unsupported,
		ensureSubscription: unsupported,
		publish,
		consume: unsupported,
		ack: unsupported,
		nack: unsupported,
		compact: unsupported,
		events: unsupported,
	};
}
const operation = durableMessagingOperation(10_000, "0000000000000001");
const input = () => ({
	operation,
	message: {
		id: "m1",
		subject: "created",
		payload: new Uint8Array([1, 2]),
		attributes: [],
	},
});

describe("AWS scoped topic publish", () => {
	it("binds the declared topic and snapshots caller-owned bytes", async () => {
		let captured: Parameters<DurableMessaging["publish"]>[0] | undefined;
		const port = fixture(async (request) => {
			captured = request;
			return { status: "committed", value: { messageId: "m1", sequence: 1 } };
		});
		const publisher = scopeAwsTopic(port, "orders", () => true);
		const source = input();
		const result = publisher.publish(source);
		source.message.payload[0] = 9;
		expect(await result).toEqual({
			status: "committed",
			value: { messageId: "m1", sequence: 1 },
		});
		expect(captured?.topic).toBe("orders");
		expect(captured?.message.payload).toEqual(new Uint8Array([1, 2]));
	});
	it("reports an in-flight publish as unknown after revocation", async () => {
		let release: (() => void) | undefined;
		let live = true;
		const port = fixture(async () => {
			await new Promise<void>((resolve) => {
				release = resolve;
			});
			return { status: "committed", value: { messageId: "m1", sequence: 1 } };
		});
		const publisher = scopeAwsTopic(port, "orders", () => live);
		const pending = publisher.publish(input());
		live = false;
		release?.();
		expect(await pending).toEqual({ status: "unknown", operation });
		expect(await publisher.publish(input())).toEqual({
			status: "unknown",
			operation,
		});
	});
});
