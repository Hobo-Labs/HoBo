import { ok, strictEqual } from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { availableParallelism } from "node:os";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import { TrafficRoute } from "../dist/domain/stations/TrafficRoute.aggregate.js";
import { Prove } from "./routing-prover.mts";
import { checkCommands } from "./routing-report.mts";

function proveRoute() {
	return Effect.runPromise(
		Prove.invariants(TrafficRoute, {
			source: new URL(
				"../dist/domain/stations/TrafficRoute.aggregate.js",
				import.meta.url,
			),
		}).pipe(Effect.provide(NodeServices.layer)),
	);
}

async function checkMigration() {
	const limit = Number(process.env.HOBO_PROOF_WORKERS ?? 2);
	ok(
		Number.isSafeInteger(limit) && limit > 0,
		"HOBO_PROOF_WORKERS must be a positive integer",
	);
	if (limit === 1 || availableParallelism() === 1) {
		const { keys } = await import("./migration-models.mts");
		return { keys, report: await proveRoute() };
	}
	const child = fork(new URL("./migration-models.mts", import.meta.url));
	let keys: string[] | undefined;
	child.once("message", (fields: string[]) => {
		keys = fields;
	});
	try {
		const [[code], report] = await Promise.all([
			once(child, "close"),
			proveRoute(),
		]);
		strictEqual(code, 0, "Migration model checks failed");
		ok(keys, "Migration model checks returned no key constraints");
		return { keys, report };
	} finally {
		if (child.exitCode === null && child.signalCode === null) child.kill();
	}
}

const { keys, report } = await checkMigration();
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
for (const key of keys) admitted.add(key);
for (const condition of report.unread)
	ok(admitted.delete(condition), condition);
for (const condition of report.unkept) ok(writes.delete(condition), condition);
ok(admitted.size === 0 && writes.size === 0);
console.log(
	report.unread.length - keys.length,
	"provider conditions share the same schema and",
	report.unkept.length,
	"provider writes preserve its refinements by the checked origin rules",
);
