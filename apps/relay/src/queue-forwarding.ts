import { createHash, timingSafeEqual } from "node:crypto";
import type { JsonValue } from "@bufbuild/protobuf";
import type { RetryHandler } from "@vercel/queue";
import { RELAY_QUEUE_TOPICS } from "./relay-queue.js";
import { PlanUsageUndelivered, RetryLater } from "./store-unavailable.js";

function relayOrigin(value: string): string {
	const url = new URL(value);
	if (
		url.protocol !== "https:" ||
		url.username ||
		url.password ||
		url.port ||
		url.pathname !== "/" ||
		url.search ||
		url.hash
	)
		throw new Error("invalid queue handoff origin");
	return url.origin;
}

export class QueueHandoffError extends Error {
	constructor(
		readonly status: number,
		readonly retryAfterSeconds: number | undefined,
	) {
		super(
			retryAfterSeconds === undefined
				? `queue handoff failed: status ${status}`
				: `queue handoff failed: status ${status}, retry-after ${retryAfterSeconds}s`,
		);
		this.name = "QueueHandoffError";
	}
}

function parseRetryAfter(
	value: string | null,
	nowMs: number,
): number | undefined {
	const text = value?.trim() ?? "";
	if (/^\d{1,9}$/.test(text)) return Number(text);
	if (
		!/^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(
			text,
		)
	)
		return undefined;
	const at = Date.parse(text);
	return Number.isNaN(at)
		? undefined
		: Math.max(0, Math.ceil((at - nowMs) / 1000));
}

export const QUEUE_REDELIVERY_MAX_SECONDS = 300;
export const PLAN_USAGE_REDELIVERY_MAX_SECONDS = 3600;
const QUEUE_REDELIVERY_BASE_SECONDS = 5;

export function queueRedeliveryDelaySeconds(options: {
	retryAfterSeconds?: number | undefined;
	deliveryCount: number;
	topicName?: string | undefined;
}): number {
	const delivery =
		Number.isSafeInteger(options.deliveryCount) && options.deliveryCount > 0
			? options.deliveryCount
			: 1;
	const backoff =
		QUEUE_REDELIVERY_BASE_SECONDS * 2 ** Math.min(delivery - 1, 6);
	const stated =
		options.retryAfterSeconds !== undefined &&
		Number.isFinite(options.retryAfterSeconds)
			? Math.ceil(options.retryAfterSeconds)
			: 0;
	const longest =
		options.topicName === RELAY_QUEUE_TOPICS.usage
			? PLAN_USAGE_REDELIVERY_MAX_SECONDS
			: QUEUE_REDELIVERY_MAX_SECONDS;
	return Math.min(
		longest,
		Math.max(Math.min(QUEUE_REDELIVERY_MAX_SECONDS, backoff), stated),
	);
}

export const redeliverRefusedWakeup: RetryHandler = (error, metadata) => {
	let stated: number | undefined;
	if (error instanceof QueueHandoffError) {
		if (error.status !== 503) return undefined;
		stated = error.retryAfterSeconds;
	} else if (error instanceof RetryLater) {
		stated = error.retryAfterMs / 1000;
	} else return undefined;
	return {
		afterSeconds: queueRedeliveryDelaySeconds({
			retryAfterSeconds: stated,
			deliveryCount: metadata.deliveryCount,
			topicName: metadata.topicName,
		}),
	};
};

export async function forwardQueueHandoff(options: {
	origin: string;
	secret: string;
	body: JsonValue;
	fetch?: typeof fetch;
	timeoutMs?: number;
	now?: () => number;
}): Promise<void> {
	const origin = relayOrigin(options.origin);
	if (Buffer.byteLength(options.secret) < 32)
		throw new Error("invalid queue handoff secret");
	const timeoutMs = options.timeoutMs ?? 120_000;
	if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000)
		throw new Error("invalid queue handoff timeout");
	const message = options.body;
	let response: Response;
	try {
		response = await (options.fetch ?? fetch)(
			`${origin}/ci/internal/queue-wakeup`,
			{
				method: "POST",
				headers: {
					authorization: `Bearer ${options.secret}`,
					"content-type": "application/json",
				},
				body: JSON.stringify(message),
				redirect: "error",
				signal: AbortSignal.timeout(timeoutMs),
			},
		);
	} catch {
		throw new Error("queue handoff unavailable");
	}
	void response.body?.cancel().catch(() => {});
	if (response.status !== 204)
		throw new QueueHandoffError(
			response.status,
			parseRetryAfter(
				response.headers.get("retry-after"),
				(options.now ?? Date.now)(),
			),
		);
}

export type QueueHandoffCodec<Message> = Readonly<{
	parse(value: JsonValue): Message;
	isRepairTick(message: Message): boolean;
	maxBodyBytes: number;
}>;

export function createQueueHandoffHandler<Message>(options: {
	origin: string;
	secret: string;
	run(message: Message): Promise<void>;
	codec: QueueHandoffCodec<Message>;
}) {
	const { codec } = options;
	const origin = relayOrigin(options.origin);
	if (Buffer.byteLength(options.secret) < 32)
		throw new Error("invalid queue handoff secret");
	const expected = createHash("sha256")
		.update(`Bearer ${options.secret}`)
		.digest();
	return async (request: Request): Promise<Response> => {
		const headers = { "cache-control": "no-store" };
		const url = new URL(request.url);
		const actual = createHash("sha256")
			.update(request.headers.get("authorization") ?? "")
			.digest();
		if (
			request.method !== "POST" ||
			url.origin !== origin ||
			url.pathname !== "/ci/internal/queue-wakeup" ||
			!timingSafeEqual(actual, expected)
		)
			return new Response(null, { status: 403, headers });
		if (
			request.headers.get("content-type")?.split(";")[0]?.trim() !==
			"application/json"
		)
			return new Response(null, { status: 415, headers });
		const declared = request.headers.get("content-length");
		if (
			declared &&
			(!/^\d+$/.test(declared) || Number(declared) > codec.maxBodyBytes)
		)
			return new Response(null, { status: 413, headers });
		if (!request.body) return new Response(null, { status: 400, headers });
		const reader = request.body.getReader();
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const timeout = new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new Error("queue handoff timed out")),
					5000,
				);
			});
			const chunks: Uint8Array[] = [];
			let total = 0;
			for (;;) {
				const part = await Promise.race([reader.read(), timeout]);
				if (part.done) break;
				total += part.value.byteLength;
				if (total > codec.maxBodyBytes)
					return new Response(null, { status: 413, headers });
				chunks.push(part.value);
			}
			let message: Message;
			try {
				message = codec.parse(
					JSON.parse(Buffer.concat(chunks).toString("utf8")),
				);
			} catch {
				return new Response(null, { status: 400, headers });
			}
			if (timer) clearTimeout(timer);
			timer = undefined;
			try {
				await options.run(message);
				return new Response(null, { status: 204, headers });
			} catch (error) {
				if (codec.isRepairTick(message))
					return new Response(null, { status: 204, headers });
				return new Response(null, {
					status: 503,
					headers:
						error instanceof RetryLater
							? {
									...headers,
									"retry-after": String(
										Math.min(
											error instanceof PlanUsageUndelivered
												? PLAN_USAGE_REDELIVERY_MAX_SECONDS
												: QUEUE_REDELIVERY_MAX_SECONDS,
											Math.max(1, Math.ceil(error.retryAfterMs / 1000)),
										),
									),
								}
							: headers,
				});
			}
		} catch {
			return new Response(null, { status: 400, headers });
		} finally {
			if (timer) clearTimeout(timer);
			void reader.cancel().catch(() => {});
			try {
				reader.releaseLock();
			} catch {}
		}
	};
}
