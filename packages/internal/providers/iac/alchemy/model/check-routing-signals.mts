import * as Prove from "@alchemy.run/domain/Prove";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import { RoutingSignal } from "../src/domain/backend-routing/RoutingSignal.aggregate.js";

const report = await Effect.runPromise(
	Prove.invariants(RoutingSignal, {
		source: new URL(
			"../src/domain/backend-routing/RoutingSignal.aggregate.ts",
			import.meta.url,
		),
	}).pipe(Effect.provide(NodeServices.layer)),
);
console.log(Prove.render(report));
