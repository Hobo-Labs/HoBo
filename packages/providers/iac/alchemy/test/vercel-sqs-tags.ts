import { getAwsStore } from "@emulators/aws";
import type { Store } from "@emulators/core";

export interface VercelSqsTagRequest {
	readonly QueueName?: string;
	readonly QueueUrl?: string;
	readonly tags?: Record<string, string>;
	readonly Tags?: Record<string, string>;
	readonly TagKeys?: string[];
}

export function withVercelSqsTags(
	store: Store,
	fetch: (request: Request) => Promise<Response> | Response,
) {
	const queues = getAwsStore(store).sqsQueues;
	const tags = new Map<number, Record<string, string>>();
	return async (request: Request): Promise<Response> => {
		const action = request.headers.get("x-amz-target");
		if (!action?.startsWith("AmazonSQS.")) return fetch(request);
		const operation = action.slice("AmazonSQS.".length);
		if (
			operation !== "CreateQueue" &&
			operation !== "DeleteQueue" &&
			operation !== "ListQueueTags" &&
			operation !== "TagQueue" &&
			operation !== "UntagQueue"
		)
			return fetch(request);
		const body = (await request.clone().json()) as VercelSqsTagRequest;
		if (operation === "CreateQueue") {
			const existing = queues.findOneBy("queue_name", body.QueueName ?? "");
			const response = await fetch(request);
			if (response.ok && !existing) {
				const queue = queues.findOneBy("queue_name", body.QueueName ?? "");
				if (queue) tags.set(queue.id, { ...(body.tags ?? body.Tags) });
			}
			return response;
		}
		const queue = queues.findOneBy("queue_url", body.QueueUrl ?? "");
		if (operation === "DeleteQueue") {
			const response = await fetch(request);
			if (queue && response.ok) tags.delete(queue.id);
			return response;
		}
		if (!queue)
			return Response.json(
				{ __type: "QueueDoesNotExist", message: "The queue does not exist." },
				{ status: 400 },
			);
		const current = tags.get(queue.id) ?? {};
		if (operation === "ListQueueTags") return Response.json({ Tags: current });
		if (operation === "TagQueue") Object.assign(current, body.Tags ?? {});
		else for (const key of body.TagKeys ?? []) delete current[key];
		tags.set(queue.id, current);
		return Response.json({});
	};
}
