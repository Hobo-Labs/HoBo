import type { Delivery } from "@alchemy.run/domain/Platform";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Latch from "effect/Latch";
import type * as Scope from "effect/Scope";
import type {
	DomainOutbox,
	StagedDelivery,
	StreamCheckpoint,
} from "./domain-platform-durable.js";

export type DeliveryStatus =
	| Readonly<{ _tag: "Delivered" }>
	| Readonly<{
			_tag: "DeliveryPending";
			targets: readonly [string, ...string[]];
	  }>;

export class DomainDeliveries extends Context.Service<
	DomainDeliveries,
	{
		readonly status: (
			modelName: string,
			checkpoint: StreamCheckpoint,
		) => Effect.Effect<DeliveryStatus>;
		readonly awaitRun: (
			modelName: string,
			checkpoint: StreamCheckpoint,
		) => Effect.Effect<DeliveryStatus>;
	}
>()("@hobo/iac-alchemy/DomainDeliveries") {}

type DeliverEffect = (delivery: Delivery) => Effect.Effect<void>;

interface DeliveryLane {
	readonly staged: StagedDelivery[];
	stalled: boolean;
}

export interface DeliveryLanes {
	readonly commit: (
		persist: () => ReadonlyArray<StagedDelivery>,
	) => Effect.Effect<ReadonlyArray<StagedDelivery>>;
	readonly awaitRun: (
		staged: ReadonlyArray<StagedDelivery>,
	) => Effect.Effect<void>;
	readonly isAwaitingRun: (staged: ReadonlyArray<StagedDelivery>) => boolean;
	readonly open: (deliver: DeliverEffect) => Effect.Effect<void>;
}

const FIRST_REDELIVERY_MILLIS = 1_000;
const LONGEST_REDELIVERY_MILLIS = 300_000;

function redeliveryDelayMillis(failures: number): number {
	return Math.min(
		LONGEST_REDELIVERY_MILLIS,
		FIRST_REDELIVERY_MILLIS * 2 ** (failures - 1),
	);
}

function laneKey({ source, target }: Delivery): string {
	return JSON.stringify([target.kind, target.name, source]);
}

export function viewDeliveries(
	staged: ReadonlyArray<StagedDelivery>,
): ReadonlyArray<StagedDelivery> {
	return staged.filter(({ delivery }) => delivery.target.kind === "view");
}

export function deliveryStatus(
	staged: ReadonlyArray<StagedDelivery>,
): DeliveryStatus {
	const [first, ...rest] = new Set(
		staged.map(({ delivery }) => delivery.target.name),
	);
	return first === undefined
		? { _tag: "Delivered" }
		: { _tag: "DeliveryPending", targets: [first, ...rest] };
}

export const createDeliveryLanes = (
	modelName: string,
	outbox: DomainOutbox,
): Effect.Effect<DeliveryLanes, never, Scope.Scope> =>
	Effect.gen(function* () {
		const scope = yield* Effect.scope;
		const lanes = new Map<string, DeliveryLane>();
		const awaitingRun = new Map<number, Deferred.Deferred<void>>();
		const opened = Latch.makeUnsafe(false);
		let deliverToTarget: DeliverEffect = () => Effect.void;
		let closed = false;

		const markRun = (ids: Iterable<number>) => {
			for (const id of ids) {
				const run = awaitingRun.get(id);
				if (run === undefined) continue;
				awaitingRun.delete(id);
				Deferred.doneUnsafe(run, Effect.void);
			}
		};
		yield* Effect.addFinalizer(() =>
			Effect.sync(() => {
				closed = true;
				markRun([...awaitingRun.keys()]);
			}),
		);

		const deliverStaged = ({ id, delivery }: StagedDelivery) =>
			Effect.suspend(() =>
				outbox.isStaged(modelName, id)
					? deliverToTarget(delivery)
					: Effect.void,
			).pipe(
				Effect.andThen(outbox.dropStaged(modelName, id)),
				Effect.as(true),
				Effect.catchCause((cause) =>
					Effect.logWarning(
						`delivery to ${delivery.target.kind} ${delivery.target.name} failed after its event committed; the outbox row stays staged for redelivery`,
						cause,
					).pipe(Effect.as(false)),
				),
			);

		const runLane = (key: string, lane: DeliveryLane) =>
			Effect.gen(function* () {
				yield* opened.await;
				let failures = 0;
				for (;;) {
					const head = lane.staged[0];
					if (head === undefined) {
						lanes.delete(key);
						return;
					}
					if (yield* deliverStaged(head)) {
						lane.staged.shift();
						lane.stalled = false;
						failures = 0;
						markRun([head.id]);
						continue;
					}
					failures += 1;
					lane.stalled = true;
					markRun(lane.staged.map(({ id }) => id));
					yield* Effect.sleep(redeliveryDelayMillis(failures));
				}
			});

		const awaitRun: DeliveryLanes["awaitRun"] = (staged) =>
			Effect.forEach(
				staged,
				({ id }) => {
					const run = awaitingRun.get(id);
					return run === undefined ? Effect.void : Deferred.await(run);
				},
				{ discard: true },
			);

		const accept = (staged: ReadonlyArray<StagedDelivery>) =>
			Effect.forEach(
				staged,
				(row) =>
					Effect.suspend(() => {
						if (closed) return Effect.void;
						const key = laneKey(row.delivery);
						const existing = lanes.get(key);
						if (existing?.stalled !== true)
							awaitingRun.set(row.id, Deferred.makeUnsafe<void>());
						if (existing !== undefined) {
							existing.staged.push(row);
							return Effect.void;
						}
						const lane = { staged: [row], stalled: false };
						lanes.set(key, lane);
						return runLane(key, lane).pipe(Effect.forkIn(scope), Effect.asVoid);
					}),
				{ discard: true },
			);

		return {
			commit: (persist) =>
				Effect.suspend(() => {
					const staged = persist();
					return accept(staged).pipe(Effect.as(staged));
				}).pipe(Effect.uninterruptible),
			awaitRun,
			isAwaitingRun: (staged) => staged.some(({ id }) => awaitingRun.has(id)),
			open: (deliver) =>
				Effect.suspend(() => {
					deliverToTarget = deliver;
					return opened.open;
				}).pipe(Effect.asVoid),
		};
	});
