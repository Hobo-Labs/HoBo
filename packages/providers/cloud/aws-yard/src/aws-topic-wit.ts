import type { DurableMessaging } from "@hobo/core";
import {
	snapshotAtomicTopicAck,
	snapshotAtomicTopicConsume,
	snapshotAtomicTopicNack,
	snapshotAtomicTopicSubscription,
} from "@hobo/runtime-core/atomic-topic-port";
import {
	createDurableMessagingLimitsGrant,
	createDurableMessagingPortMetadataGrant,
	createDurableMessagingWitHost,
	type DurableMessagingAuthorization,
	type DurableMessagingLifecycle,
	revokeDurableMessagingWitHost,
} from "@hobo/runtime-core/durable-messaging-host";
import type { AwsTopicSubscriptionRequest } from "./aws-scoped-topic.js";

const apply = Reflect.apply;
const includes = Array.prototype.includes;
const freeze = Object.freeze;

export function createAwsTopicWitScope(options: {
	readonly port: DurableMessaging;
	readonly topic: string;
	readonly allow: readonly string[];
	readonly lifecycle: DurableMessagingLifecycle;
	readonly current: (request?: AwsTopicSubscriptionRequest) => boolean;
}) {
	const { port, topic, allow, lifecycle, current } = options;
	const limitsGrant = createDurableMessagingLimitsGrant();
	const portMetadataGrant = createDurableMessagingPortMetadataGrant({
		port,
		limits: port.limits,
		verify: () => current(),
	});
	const authorize = (request: DurableMessagingAuthorization): boolean => {
		if (request.topic !== topic) return false;
		if (request.method === "publish")
			return apply(includes, allow, ["publish"]) && current();
		if (!apply(includes, allow, ["subscribe"])) return false;
		if (request.operation === undefined || request.consumerGroup === undefined)
			return false;
		try {
			const common = {
				operation: request.operation,
				consumerGroup: request.consumerGroup,
			};
			let scoped: AwsTopicSubscriptionRequest;
			switch (request.method) {
				case "ensureSubscription":
					if (
						request.deadLetterTopic === undefined ||
						request.maxDeliveryAttempts === undefined ||
						request.startAt === undefined
					)
						return false;
					scoped = {
						kind: "ensure-subscription",
						input: snapshotAtomicTopicSubscription(
							{
								operation: request.operation,
								subscription: {
									consumerGroup: request.consumerGroup,
									deadLetterTopic: request.deadLetterTopic,
									maxDeliveryAttempts: request.maxDeliveryAttempts,
									startAt: request.startAt,
								},
							},
							topic,
						),
					};
					break;
				case "consume":
					if (
						request.maxMessages === undefined ||
						request.visibilityTimeoutMs === undefined
					)
						return false;
					scoped = {
						kind: "consume",
						input: snapshotAtomicTopicConsume(
							{
								...common,
								maxMessages: request.maxMessages,
								visibilityTimeoutMs: request.visibilityTimeoutMs,
							},
							topic,
						),
					};
					break;
				case "ack":
					if (
						request.messageId === undefined ||
						request.sequence === undefined ||
						request.leaseId === undefined
					)
						return false;
					scoped = {
						kind: "ack",
						input: snapshotAtomicTopicAck(
							{
								...common,
								messageId: request.messageId,
								sequence: request.sequence,
								leaseId: request.leaseId,
							},
							topic,
						),
					};
					break;
				case "nack":
					if (
						request.messageId === undefined ||
						request.sequence === undefined ||
						request.leaseId === undefined ||
						request.reason === undefined
					)
						return false;
					scoped = {
						kind: "nack",
						input: snapshotAtomicTopicNack(
							{
								...common,
								messageId: request.messageId,
								sequence: request.sequence,
								leaseId: request.leaseId,
								reason: request.reason,
							},
							topic,
						),
					};
					break;
				default:
					return false;
			}
			return current(freeze(scoped));
		} catch {
			return false;
		}
	};
	const host = createDurableMessagingWitHost(port, {
		limitsGrant,
		portMetadataGrant,
		lifecycle,
		authorize,
	});
	return freeze({
		host,
		revoke() {
			limitsGrant.revoke();
			portMetadataGrant.revoke();
			revokeDurableMessagingWitHost(host);
		},
	});
}
