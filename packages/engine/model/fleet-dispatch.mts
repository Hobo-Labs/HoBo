import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { admissionContext } from "../../internal/economics/backend-routing/model/check-admission.mts";
import { dispatchContext } from "./mailbox.mts";

ok(admissionContext);
const guards = admissionContext
	.replace("(set-logic QF_LIA)", "")
	.replaceAll(/^\(declare-const (writer|optimal) Bool\)$/gm, "")
	.replaceAll(
		/\b(first|second|cost|minimum|ceiling|resource|provider)\b/g,
		"fleet_$1",
	);
const proof = [
	dispatchContext,
	guards,
	readFileSync(new URL("FleetDispatch.smt2", import.meta.url), "utf8"),
].join("\n");
const verify = (body: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:45"], {
		input: body,
		encoding: "utf8",
	}).trim();
strictEqual(verify(proof), "unsat\nsat\nsat\nsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(= tick observed)", "true"],
	["(= admitted admission)", "true"],
	["(not impl_epoch)", "true"],
	["(not impl_unsafeLoss)", "true"],
	["(and measuredLagPresent reportedLossSafe)", "measuredLagPresent"],
	["(and measuredLagPresent reportedLossSafe)", "reportedLossSafe"],
	["(= measuredLag loss)", "true"],
	["(not impl_lag)", "true"],
	["(not impl_current)", "true"],
	["(not impl_time)", "true"],
	["(not impl_noTarget)", "true"],
	["(not impl_noPath)", "true"],
	["(not impl_noLag)", "true"],
	["(= fenced fencing)", "true"],
	["impl_candidate (not impl_current)", "true (not impl_current)"],
	["impl_exact))", "true))"],
] as const)
	strictEqual(verify(proof.replace(from, to)).split("\n")[0], "sat", from);
console.log(
	"Fleet guards authorize the same target, observation, loss window and writer epoch at dispatch",
);
