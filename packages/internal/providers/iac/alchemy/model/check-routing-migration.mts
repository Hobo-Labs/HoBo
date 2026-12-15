import * as Prove from "@alchemy.run/domain/Prove";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import { TrafficRoute } from "../dist/domain/stations/TrafficRoute.aggregate.js";

const report = await Effect.runPromise(
	Prove.invariants(TrafficRoute, {
		source: new URL(
			"../dist/domain/stations/TrafficRoute.aggregate.js",
			import.meta.url,
		),
	}).pipe(Effect.provide(NodeServices.layer)),
);
console.log(Prove.render(report));
