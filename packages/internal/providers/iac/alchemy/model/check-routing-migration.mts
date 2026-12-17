import "./sqlite-activity.mts";
import "./sqlite-restart.mts";
import "./station-version.mts";
import "./station-key.mts";
import "./station-abort.mts";
import "./station-ramp.mts";
import "./station-clock.mts";
import "./station-receipts.mts";
import "./station-activities.mts";
import "./station-view.mts";
import "./station-arithmetic.mts";
import "./provider.mts";
import "./station-port.mts";
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import * as Prove from "@alchemy.run/domain/Prove";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import { TrafficRoute } from "../dist/domain/stations/TrafficRoute.aggregate.js";
import { checkCommands } from "./routing-report.mts";

const report = await Effect.runPromise(
	Prove.invariants(TrafficRoute, {
		source: new URL(
			"../dist/domain/stations/TrafficRoute.aggregate.js",
			import.meta.url,
		),
	}).pipe(Effect.provide(NodeServices.layer)),
);
console.log(Prove.render(report));
checkCommands(report, [
	"RegisterTrafficIncumbent",
	"ProposeBudgetMigration",
	"RecordTtlLowered",
	"RecordRampStep",
	"CompleteTrafficCutover",
	"RollbackTrafficCutover",
	"FlagCutoverReconciliation",
	"ResolveTrafficCutoverReconciliation",
]);
ok(report.invariants.some((i) => i.name === "swapCapacity"));
strictEqual(report.agreement.uncompared, 0);
ok(report.agreement.compared > 0);
deepStrictEqual(report.agreement.differs, []);
for (const rule of [
	"providerOrigin",
	"challengerOrigin",
	"loweredBeforeRamp",
	"increasingTraffic",
	"proposalClock",
	"resolutionClock",
	"completedRamp",
	"rollback",
	"migrationBinding",
]) {
	ok(report.transitions.some((t) => t.name === rule));
}
const trim = "a string with no leading or trailing whitespace";
const admitted = new Set(
	[
		"state.incumbent",
		"RegisterTrafficIncumbent.incumbent",
		"ProposeBudgetMigration.to",
		"ProposeBudgetMigration.expectedIncumbent",
	].map((field) => `${field}.provider: ${trim}`),
);
const writes = new Set(
	["RegisterTrafficIncumbent", "CompleteTrafficCutover"].map(
		(command) =>
			`${command} writes state.incumbent.provider, which has to be ${trim}: the prover does not read that check, so it is not proved kept`,
	),
);
for (const condition of report.unread)
	ok(admitted.delete(condition), condition);
for (const condition of report.unkept) ok(writes.delete(condition), condition);
console.log(
	report.unread.length,
	"provider conditions share the same schema and",
	report.unkept.length,
	"provider writes preserve its refinements by the checked origin rules",
);
