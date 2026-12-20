import { create } from "@bufbuild/protobuf";
import { RunnerRouteRequestSchema } from "@hobo/ci-core";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import { GhRelayRouteFacts } from "../domain/index.js";
import {
	StoreRouteFacts,
	type StoreRouteFactsDeps,
} from "../relay-answer/store-facts.js";

export type GhRelayRouteFactsService = Layer.Success<
	ReturnType<typeof GhRelayRouteFacts.toLayer>
>;

export const GhRelayRouteFactsFailClosed = GhRelayRouteFacts.toLayer(
	Effect.succeed({
		loadFacts: () =>
			Effect.succeed({
				fleet: null,
				ownerCanRead: false,
			}),
	}),
);

export const createGhRelayRouteFactsFromStore = (
	deps: StoreRouteFactsDeps,
): Layer.Layer<GhRelayRouteFactsService> =>
	GhRelayRouteFacts.toLayer(
		Effect.succeed({
			loadFacts: (args) => {
				const store = new StoreRouteFacts(deps);
				return Effect.gen(function* () {
					const nowMs = args.context.nowMs;
					const routeRequest = create(RunnerRouteRequestSchema, {
						repository: args.repository,
						private: args.context.isPrivate,
						event: args.context.event ?? "",
						fork: args.context.isFork,
						runId: BigInt(args.context.runId),
						runAttempt: args.context.runAttempt,
						actorId: args.actorId,
						job: args.context.jobName,
						inputs: args.context.candidates.map((c) => ({
							key: c.step,
							labels: [...c.labels],
						})),
					});
					const loaded = yield* Effect.promise(() =>
						store.facts(routeRequest, nowMs),
					);
					const readers = deps.readers;
					const readersSayOwner =
						readers === undefined
							? false
							: yield* Effect.promise(() =>
									readers(args.repository).then((set) =>
										set.has(String(args.actorId)),
									),
								);
					const ownerCanRead =
						readersSayOwner ||
						loaded.machines.some(
							(machine) =>
								machine.ownerId === args.actorId && machine.ownerCanRead,
						);
					return {
						fleet: loaded.fleet ?? null,
						repositoryAccess: loaded.repositoryAccess?.observations ?? [],
						machineInventory: loaded.machineInventory?.observations ?? [],
						ownerCanRead,
					};
				});
			},
		}),
	);
