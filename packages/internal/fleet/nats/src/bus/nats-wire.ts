import type { BusStart, Subscription } from "@hobo/fleet-core";
import {
	AckPolicy,
	DeliverPolicy,
	JetStreamApiError,
} from "@nats-io/jetstream";
import {
	type BucketName,
	bucketStream,
	bucketSubject,
	type StreamName,
} from "./names.js";
import {
	type BusConnection,
	type JetStreamManagerPort,
	type JetStreamPort,
	NATS,
	type NatsClients,
	type StreamDelivery,
} from "./nats-client.js";
import { type SharedConsumer, sharedConsumer } from "./shared-consumer.js";
import type { BusWire, PublishResult, WireMessage } from "./wire.js";

const NANOS_PER_MS = 1_000_000;
const FETCH_WAIT_MS = 2_000;
const INACTIVE_MS = 5 * 60_000;

function isSubjectFull(error: Error): boolean {
	return /maximum messages per subject/iu.test(error.message);
}

function isWrongLastSequence(error: Error): boolean {
	return (
		error instanceof JetStreamApiError &&
		(error.code === 10071 || /wrong last sequence/iu.test(error.message))
	);
}

async function* wireMessages(
	messages: AsyncIterable<StreamDelivery>,
): AsyncIterable<WireMessage> {
	for await (const { subject, data, seq } of messages)
		yield { subject, data, sequence: seq };
}

export type NatsWireOptions = Readonly<{
	consumerName: () => string;
	onStatus?: (status: "connected" | "disconnected" | "closed") => void;
	onSkipped?: (message: WireMessage) => void;
}>;

export function natsWire(
	connection: BusConnection,
	options: NatsWireOptions,
	clients: Pick<NatsClients, "jetstream" | "jetstreamManager"> = NATS,
): BusWire {
	const js: JetStreamPort = clients.jetstream(connection);
	let manager: Promise<JetStreamManagerPort> | undefined;
	const jsm = () => {
		manager ??= clients.jetstreamManager(connection, { checkAPI: false });
		return manager;
	};
	const shared = new Map<
		string,
		Readonly<{ filter: string; consumer: SharedConsumer }>
	>();
	let state: "connected" | "disconnected" | "closed" = "connected";
	void (async () => {
		for await (const status of connection.status()) {
			if (status.type === "disconnect") state = "disconnected";
			else if (status.type === "reconnect") state = "connected";
			else continue;
			if (state === "connected")
				for (const { consumer } of shared.values()) consumer.reopen();
			options.onStatus?.(state);
		}
	})();
	void connection.closed().then(() => {
		state = "closed";
		options.onStatus?.("closed");
	});

	const lastOn = async (
		stream: string,
		subject: string,
	): Promise<WireMessage | undefined> => {
		const stored = await (await jsm()).direct.getMessage(stream, {
			last_by_subj: subject,
		});
		return stored === null
			? undefined
			: { subject: stored.subject, data: stored.data, sequence: stored.seq };
	};

	const createConsumer = async (
		stream: string,
		name: string,
		filter: string,
		deliver: BusStart | "last-per-subject",
	) => {
		const manager = await jsm();
		await manager.consumers.delete(stream, name).catch(() => false);
		const start =
			deliver === "start"
				? { deliver_policy: DeliverPolicy.All }
				: deliver === "new"
					? { deliver_policy: DeliverPolicy.New }
					: deliver === "last-per-subject"
						? { deliver_policy: DeliverPolicy.LastPerSubject }
						: {
								deliver_policy: DeliverPolicy.StartSequence,
								opt_start_seq: deliver.after + 1,
							};
		const created = await manager.consumers.add(stream, {
			name,
			filter_subject: filter,
			ack_policy: AckPolicy.None,
			inactive_threshold: INACTIVE_MS * NANOS_PER_MS,
			...start,
		});
		return {
			after: created.delivered.stream_seq,
			consumer: await js.consumers.get(stream, name),
			remove: () => manager.consumers.delete(stream, name).catch(() => false),
		};
	};

	const snapshots = new Map<string, Promise<void>>();
	const inTurn = <T>(key: string, read: () => Promise<T>): Promise<T> => {
		const result = (snapshots.get(key) ?? Promise.resolve()).then(read);
		const settled = result.then(
			() => undefined,
			() => undefined,
		);
		snapshots.set(key, settled);
		void settled.then(() => {
			if (snapshots.get(key) === settled) snapshots.delete(key);
		});
		return result;
	};

	const consumerOn = (stream: string, filter: string): SharedConsumer => {
		const name = options.consumerName();
		const key = `${stream}.${name}`;
		const known = shared.get(key);
		if (known !== undefined) {
			if (known.filter !== filter)
				throw new Error(
					`consumer ${name} already reads ${known.filter} of ${stream}`,
				);
			return known.consumer;
		}
		const consumer = sharedConsumer(
			async (from) => {
				const opened = await createConsumer(stream, name, filter, from);
				let stop = async () => undefined;
				return {
					after: opened.after,
					async read() {
						const messages = await opened.consumer.consume({
							max_messages: 256,
						});
						stop = async () => {
							await messages.close();
						};
						return wireMessages(messages);
					},
					async close() {
						try {
							await stop();
						} finally {
							await opened.remove();
						}
					},
				};
			},
			() => state !== "closed",
			() => shared.delete(key),
			(message) => options.onSkipped?.(message),
		);
		shared.set(key, { filter, consumer });
		return consumer;
	};

	const snapshot = (
		stream: string,
		filter: string,
		deliver: "start" | "last-per-subject",
		limit: number,
	) => {
		const name = options.consumerName();
		return inTurn(`${stream}.${name}`, () =>
			snapshotAs(name, stream, filter, deliver, limit),
		);
	};

	const snapshotAs = async (
		name: string,
		stream: string,
		filter: string,
		deliver: "start" | "last-per-subject",
		limit: number,
	): Promise<Readonly<{ messages: WireMessage[]; capped: boolean }>> => {
		const { consumer, remove } = await createConsumer(
			stream,
			name,
			filter,
			deliver,
		);
		const messages: WireMessage[] = [];
		try {
			if ((await consumer.info(true)).num_pending === 0)
				return { messages, capped: false };
			for (;;) {
				const batch = await consumer.fetch({
					max_messages: Math.min(256, limit + 1 - messages.length),
					expires: FETCH_WAIT_MS,
				});
				let pending = 0;
				let received = 0;
				for await (const message of batch) {
					messages.push({
						subject: message.subject,
						data: message.data,
						sequence: message.seq,
					});
					pending = message.info.pending;
					received += 1;
					if (pending === 0) break;
				}
				if (messages.length > limit)
					return { messages: messages.slice(0, limit), capped: true };
				if (received === 0 || pending === 0) return { messages, capped: false };
			}
		} finally {
			await remove();
		}
	};

	return {
		async kvGet(bucket, key) {
			const last = await lastOn(
				bucketStream(bucket),
				bucketSubject(bucket, key),
			);
			return last === undefined || last.data.length === 0
				? undefined
				: last.data;
		},
		async kvPut(bucket, key, value) {
			await js.publish(bucketSubject(bucket, key), value);
		},
		async kvCreate(bucket: BucketName, key, value, ttlMs) {
			try {
				await js.publish(bucketSubject(bucket, key), value, {
					expect: { lastSubjectSequence: 0 },
					ttl: `${Math.max(1, Math.ceil(ttlMs / 1000))}s`,
				});
				return true;
			} catch (error) {
				if (error instanceof Error && isWrongLastSequence(error)) return false;
				throw error;
			}
		},
		async kvEntries(bucket, prefix, limit) {
			const head = `$KV.${bucket}.`;
			const { messages, capped } = await snapshot(
				bucketStream(bucket),
				prefix === "" ? `${head}>` : `${head}${prefix}>`,
				"last-per-subject",
				limit,
			);
			return {
				entries: messages
					.filter((message) => message.data.length > 0)
					.map((message) => ({
						key: message.subject.slice(head.length),
						value: message.data,
					})),
				capped,
			};
		},
		async streamPublish(stream, subject, data): Promise<PublishResult> {
			try {
				await js.publish(subject, data, { expect: { streamName: stream } });
				return "stored";
			} catch (error) {
				if (error instanceof Error && isSubjectFull(error))
					return "subject-full";
				throw error;
			}
		},
		streamLast: (stream, subject) => lastOn(stream, subject),
		async streamDelete(stream: StreamName, sequence) {
			await (await jsm()).streams.deleteMessage(stream, sequence, false);
		},
		async streamRead(stream, filter) {
			const { messages } = await snapshot(
				stream,
				filter,
				"start",
				Number.MAX_SAFE_INTEGER,
			);
			return messages;
		},
		consume: (stream, filter, from, handler) =>
			consumerOn(stream, filter).subscribe(from, handler),
		async publish(subject, data) {
			connection.publish(subject, data);
			await connection.flush();
		},
		subscribe(subject, handler): Subscription {
			const subscription = connection.subscribe(subject);
			const running = (async () => {
				for await (const message of subscription)
					await handler(message.subject, message.data);
			})();
			running.catch(() => undefined);
			return {
				async stop() {
					subscription.unsubscribe();
					await running.catch(() => undefined);
				},
			};
		},
		status: () => state,
		async close() {
			if (state === "closed") return;
			state = "closed";
			await connection.close();
		},
	};
}
