import type {
	EventEnvelope,
	EventStore,
	Streamer,
	StreamerWritable,
	Subscription,
} from "@hobo/core";
import { parseRunId } from "@hobo/core";

import {
	createSubscriptionClosedEvent,
	createSubscriptionOpenedEvent,
	createSubscriptionPushedEvent,
	createSubscriptionRecomputedEvent,
	type ReactiveFact,
} from "./events.js";

export interface Materialization<S> {
	name: string;
	readSet: readonly string[];
	initialState: S;
	fold: (state: S, event: EventEnvelope) => S;
}

export function defineMaterialization<S>(
	definition: Materialization<S>,
): Materialization<S> {
	if (!definition.name) throw new TypeError("materialization name is required");
	if (Object(definition.fold) !== definition.fold) {
		throw new TypeError("materialization fold must be a function");
	}
	return definition;
}

interface MaterializedView<S> {
	readonly value: S;
	readonly seq: number;
}

function foldMaterializedView<S>(
	materialization: Materialization<S>,
	view: MaterializedView<S>,
	event: EventEnvelope,
): MaterializedView<S> {
	if (!materialization.readSet.includes(event.type)) return view;
	return {
		value: materialization.fold(view.value, Object.freeze(clone(event))),
		seq: Math.max(view.seq, event.seq),
	};
}

export interface SubscriptionHandle<S> {
	readonly subscriptionId: string;
	current(): MaterializedView<S>;
	awaitSeq(seq: number): Promise<MaterializedView<S>>;
	facts(): ReactiveFact[];
	close(reason?: string): void;
}

export interface Reactor {
	subscribe<S>(
		materialization: Materialization<S>,
		options: { subscriptionId: string; replayStreamId?: string },
	): Promise<SubscriptionHandle<S>>;
}

function clone<T>(value: T): T {
	return value === undefined ? value : structuredClone(value);
}

function hashReadSet(readSet: readonly string[], seq: number): string {
	return `${[...readSet].sort().join(",")}@${seq}`;
}

export function createReactor(deps: {
	store: EventStore;
	streamer: Streamer;
}): Reactor {
	return {
		async subscribe<S>(
			materialization: Materialization<S>,
			options: { subscriptionId: string; replayStreamId?: string },
		): Promise<SubscriptionHandle<S>> {
			const { subscriptionId } = options;
			const run = deps.streamer.createRun({
				runId: parseRunId(subscriptionId),
			});
			const writable: StreamerWritable = run.getWritable();

			let view: MaterializedView<S> = {
				value: clone(materialization.initialState),
				seq: 0,
			};
			const current = (): MaterializedView<S> => ({
				value: clone(view.value),
				seq: view.seq,
			});
			const facts: ReactiveFact[] = [
				createSubscriptionOpenedEvent({
					subscriptionId,
					materialization: materialization.name,
					readSet: materialization.readSet,
				}),
			];
			const waiters: Array<{ seq: number; resolve: () => void }> = [];

			function apply(event: EventEnvelope): void {
				const next = foldMaterializedView(materialization, view, event);
				if (next === view) return;
				view = next;
				facts.push(
					createSubscriptionRecomputedEvent({
						subscriptionId,
						seq: view.seq,
						readSetHash: hashReadSet(materialization.readSet, view.seq),
					}),
				);
				void writable.write(current());
				facts.push(
					createSubscriptionPushedEvent({
						subscriptionId,
						seq: view.seq,
						resultCount: Array.isArray(view.value) ? view.value.length : 1,
					}),
				);
				for (let i = waiters.length - 1; i >= 0; i -= 1) {
					if (view.seq >= waiters[i].seq) {
						waiters[i].resolve();
						waiters.splice(i, 1);
					}
				}
			}

			if (options.replayStreamId) {
				for await (const event of deps.store.read(options.replayStreamId)) {
					apply(event);
				}
			}

			const storeSub: Subscription = deps.store.subscribe({}, (event) => {
				apply(event);
			});

			return {
				subscriptionId,
				current,
				awaitSeq(seq) {
					if (view.seq >= seq) return Promise.resolve(current());
					return new Promise((resolve) => {
						waiters.push({
							seq,
							resolve: () => resolve(current()),
						});
					});
				},
				facts() {
					return [...facts];
				},
				close(reason = "client-closed") {
					storeSub.unsubscribe();
					deps.streamer.teardownRun(parseRunId(subscriptionId), reason);
					facts.push(createSubscriptionClosedEvent({ subscriptionId, reason }));
				},
			};
		},
	};
}
