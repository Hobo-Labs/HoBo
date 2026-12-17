import "./fleet-replay.mts";
import "./fleet-capacity.mts";
import "./signal-api.mts";
import "./journal.mts";
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import * as Prove from "@alchemy.run/domain/Prove";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import { RoutingSignal } from "../dist/domain/backend-routing/RoutingSignal.aggregate.js";

const report = await Effect.runPromise(
	Prove.invariants(RoutingSignal, {
		source: new URL(
			"../dist/domain/backend-routing/RoutingSignal.aggregate.js",
			import.meta.url,
		),
	}).pipe(Effect.provide(NodeServices.layer)),
);
console.log(Prove.render(report));
strictEqual(report.agreement.uncompared, 0);
ok(report.agreement.compared > 0);
deepStrictEqual(report.agreement.differs, []);
deepStrictEqual(report.unread, []);
deepStrictEqual(report.unkept, []);
deepStrictEqual(
	report.invariants.map((i) => i.name),
	["positiveRevision"],
);
for (const name of [
	"monotone",
	"singleFlight",
	"freshReservation",
	"matchedReceipt",
	"boundObservation",
	"boundSettlement",
])
	ok(report.transitions.some((t) => t.name === name));
