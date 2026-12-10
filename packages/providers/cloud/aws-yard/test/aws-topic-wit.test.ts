import {
	DURABLE_MESSAGING_LIMITS,
	DURABLE_MESSAGING_WIT_INTERFACE,
	type DurableMessaging,
} from "@hobo/core";
import {
	createDurableMessagingLifecycle,
	instantiateDurableMessagingAsync,
} from "@hobo/runtime-core/durable-messaging-host";
import { expect, it, vi } from "vitest";
import type { AwsTopicSubscriptionRequest } from "../src/aws-scoped-topic.js";
import { createAwsTopicWitScope } from "../src/aws-topic-wit.js";

const expiresAtMs = 2_000_000_000_000;
const operation = {
	id: `v1.${expiresAtMs}.abcdefghijklmnop`,
	expiresAtMs: BigInt(expiresAtMs),
};
const subscription = {
	topic: "orders",
	consumerGroup: "workers",
	deadLetterTopic: "dead",
	maxDeliveryAttempts: 3,
	startAt: "earliest" as const,
};

it("checks the complete subscription claim before dispatch and disclosure", async () => {
	let allowDisclosure = true;
	let revokeDuringDispatch = false;
	const ensureSubscription = vi.fn<DurableMessaging["ensureSubscription"]>(
		async ({ subscription: value }) => {
			if (revokeDuringDispatch) allowDisclosure = false;
			return {
				status: "committed",
				value: {
					subscription: value,
					firstAvailableSequence: 1,
					historyTruncated: false,
				},
			};
		},
	);
	const unsupported = async () => {
		throw new Error("unexpected call");
	};
	const port: DurableMessaging = {
		limits: DURABLE_MESSAGING_LIMITS,
		ensureTopic: unsupported,
		ensureSubscription,
		publish: unsupported,
		consume: unsupported,
		ack: unsupported,
		nack: unsupported,
		compact: unsupported,
		events: unsupported,
	};
	const checks: string[] = [];
	const scope = createAwsTopicWitScope({
		port,
		topic: "orders",
		allow: ["publish", "subscribe"],
		lifecycle: createDurableMessagingLifecycle(),
		current: (request) => {
			if (!request) return true;
			checks.push(request.kind);
			return (
				request.kind === "ensure-subscription" &&
				request.input.subscription.consumerGroup === "workers" &&
				request.input.subscription.deadLetterTopic === "dead" &&
				allowDisclosure
			);
		},
	});
	expect(
		(await scope.host.ensureSubscription({ operation, subscription })).tag,
	).toBe("committed");
	expect(checks).toEqual(["ensure-subscription", "ensure-subscription"]);
	expect(ensureSubscription).toHaveBeenCalledTimes(1);
	expect(
		(await scope.host.ensureTopic({ operation, topic: "orders" })).tag,
	).toBe("unknown");
	expect(
		(
			await scope.host.compact({
				operation,
				topic: "orders",
				throughSequence: 1n,
			})
		).tag,
	).toBe("unknown");
	expect(await scope.host.events({ afterSequence: 0n, limit: 1 })).toEqual({
		tag: "rejected",
		val: "unavailable",
	});
	expect(
		(
			await scope.host.ensureSubscription({
				operation,
				subscription: { ...subscription, consumerGroup: "other" },
			})
		).tag,
	).toBe("unknown");
	expect(ensureSubscription).toHaveBeenCalledTimes(1);
	revokeDuringDispatch = true;
	expect(
		(await scope.host.ensureSubscription({ operation, subscription })).tag,
	).toBe("unknown");
	expect(ensureSubscription).toHaveBeenCalledTimes(2);
	expect(
		(
			await scope.host.ensureSubscription({
				operation,
				subscription: { ...subscription, topic: "other" },
			})
		).tag,
	).toBe("unknown");
	scope.revoke();
	expect(await scope.host.limits()).toEqual({ tag: "unavailable" });
	vi.stubGlobal("WebAssembly", { Suspending: () => {}, promising: () => {} });
	try {
		const instantiate = vi.fn(() => "started");
		expect(
			await instantiateDurableMessagingAsync(scope.host, {
				component: {
					digest: `sha256:${"a".repeat(64)}`,
					imports: [DURABLE_MESSAGING_WIT_INTERFACE],
					instantiate,
				},
				verify: () => true,
			}),
		).toEqual({ status: "unknown" });
		expect(instantiate).not.toHaveBeenCalled();
	} finally {
		vi.unstubAllGlobals();
	}
});

it("passes consume, acknowledgement and rejection details to the verifier", async () => {
	const unsupported = vi.fn(async () => {
		throw new Error("unexpected call");
	});
	const port: DurableMessaging = {
		limits: DURABLE_MESSAGING_LIMITS,
		ensureTopic: unsupported,
		ensureSubscription: unsupported,
		publish: unsupported,
		consume: unsupported,
		ack: unsupported,
		nack: unsupported,
		compact: unsupported,
		events: unsupported,
	};
	const requests: AwsTopicSubscriptionRequest[] = [];
	const scope = createAwsTopicWitScope({
		port,
		topic: "orders",
		allow: ["subscribe"],
		lifecycle: createDurableMessagingLifecycle(),
		current: (request) => {
			if (request) {
				requests.push(request);
				return false;
			}
			return true;
		},
	});
	const receipt = {
		operation,
		topic: "orders",
		consumerGroup: "workers",
		messageId: "message-1",
		sequence: 7n,
		leaseId: "lease-1",
	};
	expect(
		(
			await scope.host.consume({
				operation,
				topic: "orders",
				consumerGroup: "workers",
				maxMessages: 2,
				visibilityTimeoutMs: 500n,
			})
		).tag,
	).toBe("unknown");
	expect((await scope.host.ack(receipt)).tag).toBe("unknown");
	expect((await scope.host.nack({ ...receipt, reason: "retry" })).tag).toBe(
		"unknown",
	);
	expect(requests).toMatchObject([
		{
			kind: "consume",
			input: {
				topic: "orders",
				consumerGroup: "workers",
				maxMessages: 2,
				visibilityTimeoutMs: 500,
			},
		},
		{
			kind: "ack",
			input: {
				topic: "orders",
				consumerGroup: "workers",
				messageId: "message-1",
				sequence: 7,
				leaseId: "lease-1",
			},
		},
		{
			kind: "nack",
			input: {
				topic: "orders",
				consumerGroup: "workers",
				messageId: "message-1",
				sequence: 7,
				leaseId: "lease-1",
				reason: "retry",
			},
		},
	]);
	expect(unsupported).not.toHaveBeenCalled();
	scope.revoke();
});
