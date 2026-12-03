import type { DurableMessaging } from "@hobo/core";
import {
	type AtomicTopicPublishInput,
	snapshotAtomicTopicPublish,
} from "@hobo/runtime/atomic-topic-publish-port";

export interface AwsTopicPublisher {
	publish(
		input: AtomicTopicPublishInput,
	): ReturnType<DurableMessaging["publish"]>;
}
export function scopeAwsTopic(
	port: DurableMessaging,
	topic: string,
	live: () => boolean,
): AwsTopicPublisher {
	const permitted = () => {
		try {
			return live() === true;
		} catch {
			return false;
		}
	};
	return Object.freeze({
		async publish(input: AtomicTopicPublishInput) {
			const request = snapshotAtomicTopicPublish(input, topic);
			const unknown = () => ({
				status: "unknown" as const,
				operation: request.operation,
			});
			if (!permitted()) return unknown();
			try {
				const result = await port.publish(request);
				return permitted() ? result : unknown();
			} catch {
				return unknown();
			}
		},
	});
}
