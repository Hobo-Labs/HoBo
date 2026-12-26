import { compareSequences, sequence } from "@hobo/core/order";
import type { BusStart, Subscription } from "@hobo/fleet-core";
import type { WireMessage } from "./wire.js";

const REOPEN_MS = 1_000;

export type OpenedConsumer = Readonly<{
	after: number;
	read(): Promise<AsyncIterable<WireMessage>>;
	close(): Promise<void>;
}>;

type Reader = Readonly<{ opened: OpenedConsumer; stop(): Promise<void> }>;

type Subscriber = {
	readonly from: BusStart;
	readonly handler: (message: WireMessage) => Promise<void>;
	after: number | undefined;
	delivering: Promise<void>;
};

export type SharedConsumer = Readonly<{
	subscribe(from: BusStart, handler: Subscriber["handler"]): Subscription;
	reopen(): void;
}>;

export function sharedConsumer(
	open: (from: BusStart) => Promise<OpenedConsumer>,
	reopenable: () => boolean,
	emptied: () => void,
): SharedConsumer {
	const subscribers = new Set<Subscriber>();
	let reader: Reader | undefined;
	let turn: Promise<void> = Promise.resolve();
	let lost = false;
	let retry: ReturnType<typeof setTimeout> | undefined;

	function deliver(message: WireMessage): Promise<void> {
		const due = [...subscribers].filter(
			({ after }) =>
				after !== undefined &&
				compareSequences(sequence(message.sequence), sequence(after)) > 0,
		);
		for (const subscriber of due) {
			subscriber.after = message.sequence;
			subscriber.delivering = subscriber
				.handler(message)
				.catch(() => leave(subscriber));
		}
		return Promise.all(due.map(({ delivering }) => delivering)).then(
			() => undefined,
		);
	}

	async function start(opened: OpenedConsumer): Promise<Reader> {
		const messages = await opened.read().catch(async (cause) => {
			await opened.close();
			throw cause;
		});
		let stopped = false;
		const running = (async () => {
			for await (const message of messages) {
				if (stopped) break;
				await deliver(message);
			}
		})()
			.catch(() => undefined)
			.then(() => {
				if (stopped) return;
				lost = true;
				retryLater();
			});
		return {
			opened,
			async stop() {
				stopped = true;
				await opened.close();
				await running;
			},
		};
	}

	async function openForAll(): Promise<OpenedConsumer | undefined> {
		let opened: OpenedConsumer | undefined;
		for (const subscriber of subscribers)
			if (subscriber.after === undefined) {
				opened = await open(subscriber.from);
				subscriber.after = opened.after;
			}
		const positions = [...subscribers].flatMap(({ after }) =>
			after === undefined ? [] : [after],
		);
		if (positions.length === 0) return opened;
		const after = Math.min(...positions);
		return opened?.after === after ? opened : open({ after });
	}

	async function arrange(): Promise<void> {
		const waiting = [...subscribers].some(({ after }) => after === undefined);
		if (reader !== undefined && !lost && !waiting && subscribers.size > 0)
			return;
		lost = false;
		const previous = reader;
		reader = undefined;
		await previous?.stop();
		if (subscribers.size === 0) return emptied();
		const opened = await openForAll();
		if (opened !== undefined) reader = await start(opened);
	}

	function retryLater(): void {
		if (subscribers.size === 0 || !reopenable()) return;
		clearTimeout(retry);
		retry = setTimeout(() => void schedule(), REOPEN_MS);
		retry.unref();
	}

	function schedule(): Promise<void> {
		clearTimeout(retry);
		turn = turn.then(arrange).catch(retryLater);
		return turn;
	}

	function leave(subscriber: Subscriber): void {
		if (subscribers.delete(subscriber) && subscribers.size === 0)
			void schedule();
	}

	return {
		reopen() {
			lost = true;
			void schedule();
		},
		subscribe(from, handler) {
			const subscriber: Subscriber = {
				from,
				handler,
				after: undefined,
				delivering: Promise.resolve(),
			};
			subscribers.add(subscriber);
			void schedule();
			return {
				async stop() {
					leave(subscriber);
					await subscriber.delivering;
					if (subscribers.size === 0) await turn;
				},
			};
		},
	};
}
