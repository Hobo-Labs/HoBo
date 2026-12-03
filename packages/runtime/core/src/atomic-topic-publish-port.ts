import { createHash } from "node:crypto";
import { types } from "node:util";
import type {
	DurableMessaging,
	DurableMessagingOperation,
	DurableMessagingOutcome,
} from "@hobo/core";
import {
	type AtomicTopicStore,
	createAtomicDurableTopicJournalStore,
} from "./atomic-topic-journal.js";
import {
	integer,
	message,
	permanentlyMalformedOperation,
	record,
	requestOperation,
	text,
} from "./durable-topic-codec.js";
import { runDurableTopicJournalWithStore } from "./durable-topic-journal.js";
import {
	DURABLE_TOPIC_REDUCER_LIMITS,
	reduceDurableTopicWithDeclaredTopics,
} from "./durable-topic-reducer.js";

type Claim = Parameters<
	Parameters<typeof runDurableTopicJournalWithStore>[3]
>[0];
export interface AtomicTopicPublishOptions {
	readonly store: AtomicTopicStore;
	readonly scope: { readonly tenant: string; readonly instance: string };
	readonly semanticDigest: string;
	readonly topic: string;
	readonly now: () => number;
	readonly authorize: (claim: Claim) => boolean;
}
export interface AtomicTopicPublishIdentity {
	readonly store: AtomicTopicStore;
	readonly tenant: string;
	readonly instance: string;
	readonly semanticDigest: string;
	readonly topic: string;
}
const identities = new WeakMap<object, AtomicTopicPublishIdentity>();
/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof */
export function inspectAtomicTopicPublishPort(
	value: unknown,
): AtomicTopicPublishIdentity | undefined {
	return typeof value === "object" && value !== null && !types.isProxy(value)
		? identities.get(value)
		: undefined;
}
export function createAtomicTopicPublishPort(
	options: AtomicTopicPublishOptions,
): DurableMessaging {
	const config = record(options, [
		"store",
		"scope",
		"semanticDigest",
		"topic",
		"now",
		"authorize",
	]);
	const scope = record(config.scope, ["tenant", "instance"]);
	const tenant = text(scope.tenant, 128);
	const instance = text(scope.instance, 128);
	const sourceDigest = text(config.semanticDigest, 71);
	const topic = text(config.topic, DURABLE_TOPIC_REDUCER_LIMITS.nameBytes);
	const semanticDigest = `sha256:${createHash("sha256")
		.update(JSON.stringify(["atomic-topic/v1", sourceDigest, topic]))
		.digest("hex")}`;
	if (
		!/^sha256:[0-9a-f]{64}$/u.test(sourceDigest) ||
		typeof config.store !== "object" ||
		config.store === null ||
		types.isProxy(config.store) ||
		typeof config.now !== "function" ||
		types.isProxy(config.now) ||
		typeof config.authorize !== "function" ||
		types.isProxy(config.authorize)
	)
		throw new TypeError("atomic_topic.invalid_options");
	const store = config.store as AtomicTopicStore;
	const now = config.now as () => number;
	const authorize = config.authorize as (claim: Claim) => boolean;
	const journal = createAtomicDurableTopicJournalStore(store);
	const limits = DURABLE_TOPIC_REDUCER_LIMITS;
	async function mutation<T>(
		input: unknown,
		method: "ensure-topic" | "publish",
		capture: (operation: DurableMessagingOperation) => {
			readonly payload: object;
			readonly expected: string;
		},
		receive: (value: unknown, expected: string) => T,
	): Promise<DurableMessagingOutcome<T>> {
		let operation: DurableMessagingOperation;
		try {
			operation = requestOperation(input);
		} catch (error) {
			if (permanentlyMalformedOperation(input))
				return { status: "rejected", code: "invalid-argument" };
			throw error;
		}
		try {
			const { payload, expected } = capture(operation);
			const request = new TextEncoder().encode(JSON.stringify(payload));
			const result = await runDurableTopicJournalWithStore(
				journal,
				{
					operation,
					scope: { tenant, instance },
					semanticDigest,
					method,
					request,
				},
				now,
				authorize,
				(state, timestamp, encoded) =>
					reduceDurableTopicWithDeclaredTopics(
						state,
						method,
						JSON.parse(Buffer.from(encoded, "base64").toString("utf8")),
						timestamp,
						[topic],
					),
			);
			if (result.status !== "committed") return result;
			return {
				status: "committed",
				value: receive(JSON.parse(result.value), expected),
			};
		} catch {
			return { status: "unknown", operation };
		}
	}
	const unsupported = async () => ({
		status: "rejected" as const,
		code: "unsupported" as const,
	});
	const port: DurableMessaging = Object.freeze({
		limits,
		ensureTopic: (input: Parameters<DurableMessaging["ensureTopic"]>[0]) =>
			mutation(
				input,
				"ensure-topic",
				(operation) => {
					const fields = record(input, ["operation", "topic"]);
					const target = text(fields.topic, limits.nameBytes);
					if (target !== topic)
						throw new TypeError("atomic_topic.topic_mismatch");
					return { payload: { operation, topic: target }, expected: target };
				},
				(value, expected) => {
					const fields = record(value, ["topic"]);
					if (fields.topic !== expected)
						throw new TypeError("atomic_topic.invalid_receipt");
					return { topic: expected };
				},
			),
		publish: (input: Parameters<DurableMessaging["publish"]>[0]) =>
			mutation(
				input,
				"publish",
				(operation) => {
					const fields = record(input, ["operation", "topic", "message"]);
					const target = text(fields.topic, limits.nameBytes);
					if (target !== topic)
						throw new TypeError("atomic_topic.topic_mismatch");
					const snapshot = message(fields.message, limits);
					return {
						payload: { operation, topic: target, message: snapshot },
						expected: snapshot.id,
					};
				},
				(value, expected) => {
					const fields = record(value, ["messageId", "sequence"]);
					if (fields.messageId !== expected)
						throw new TypeError("atomic_topic.invalid_receipt");
					return {
						messageId: expected,
						sequence: integer(fields.sequence, Number.MAX_SAFE_INTEGER, 1),
					};
				},
			),
		ensureSubscription: unsupported,
		consume: unsupported,
		ack: unsupported,
		nack: unsupported,
		compact: unsupported,
		events: unsupported,
	});
	identities.set(
		port,
		Object.freeze({ store, tenant, instance, semanticDigest, topic }),
	);
	return port;
}
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof */

export type AtomicTopicPublishInput = Omit<
	Parameters<DurableMessaging["publish"]>[0],
	"topic"
>;
export function snapshotAtomicTopicPublish(
	input: AtomicTopicPublishInput,
	topic: string,
): Parameters<DurableMessaging["publish"]>[0] {
	const operation = requestOperation(input);
	const fields = record(input, ["operation", "message"]);
	const snapshot = message(fields.message, DURABLE_TOPIC_REDUCER_LIMITS);
	return {
		operation,
		topic: text(topic, DURABLE_TOPIC_REDUCER_LIMITS.nameBytes),
		message: {
			...snapshot,
			payload: new Uint8Array(Buffer.from(snapshot.payload, "base64")),
		},
	};
}
