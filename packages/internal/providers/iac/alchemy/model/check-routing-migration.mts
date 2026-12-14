import "./station-port.mts";
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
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
strictEqual(report.agreement.uncompared, 0);
ok(report.agreement.compared > 0);
deepStrictEqual(report.agreement.differs, []);
for (const rule of [
	"providerOrigin",
	"challengerOrigin",
	"loweredBeforeRamp",
	"increasingTraffic",
	"completedRamp",
	"rollback",
	"migrationBinding",
]) {
	ok(report.transitions.some((t) => t.name === rule));
}
for (const condition of report.unread)
	ok(
		/^(state\.incumbent|RegisterTrafficIncumbent\.incumbent|ProposeBudgetMigration\.(expectedIncumbent|to))\.provider: a string with no leading or trailing whitespace$/.test(
			condition,
		),
		condition,
	);
for (const condition of report.unkept)
	ok(
		condition.includes(
			"writes state.incumbent.provider, which has to be a string with no leading or trailing whitespace:",
		),
		condition,
	);
strictEqual(
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:30"], {
		input: readFileSync(new URL("ProviderOrigin.smt2", import.meta.url)),
		encoding: "utf8",
	}).trim(),
	"sat\nsat\nunsat",
);
console.log(
	"Both proved origin rules preserve every unary provider refinement, including trimming",
);
