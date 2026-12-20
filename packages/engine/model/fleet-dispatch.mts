import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import {
	admissionContext,
	fleetProjection,
} from "../../internal/economics/backend-routing/model/check-admission.mts";
import { dispatchContext } from "./mailbox.mts";

ok(admissionContext);
const guards = admissionContext
	.replace("(set-logic QF_LIA)", "")
	.replaceAll(/^\(declare-const (writer|optimal) Bool\)$/gm, "")
	.replaceAll(
		/\b(first|second|cost|minimum|ceiling|resource|provider)\b/g,
		"fleet_$1",
	);
const witness = fleetProjection.replaceAll(/\bearliest\b/g, "fleetEarliest");
const proof = [
	dispatchContext,
	guards,
	witness,
	readFileSync(new URL("FleetDispatch.smt2", import.meta.url), "utf8"),
].join("\n");
const verify = (body: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:45"], {
		input: body,
		encoding: "utf8",
	}).trim();
const scan = [dispatchContext, guards, witness].join("\n");
strictEqual(verify(scan), "unsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(and reportedLossSafe (measuredAt k)", "(and true (measuredAt k)"],
	["(measuredAt k)", "true"],
	["(= (lagAt k) loss)", "true"],
	[
		"(and witnessed (= (targetAt fleetPick) chosenTarget))",
		"(= (targetAt fleetPick) chosenTarget)",
	],
	["(lagAt fleetPick)", "(lagAt (+ fleetPick 1))"],
] as const)
	strictEqual(verify(scan.replace(from, to)).split("\n")[0], "sat", from);
strictEqual(
	verify(proof),
	"unsat\nsat\nsat\nsat\nunsat\nsat\nsat\nsat\nsat\nsat\nsat\nsat",
);
for (const [from, to] of [
	["(= tick observed)", "true"],
	["(= admitted admission)", "(= admitted false)"],
	["(and reserved (not expired))", "false"],
	["(and settled (not expired) success)", "false"],
	[
		"live encodable pathsNamed targetAuthorized",
		"live pathsNamed targetAuthorized",
	],
	[
		"live encodable pathsNamed targetAuthorized",
		"live encodable targetAuthorized",
	],
	["fleetReady accepted fresh)", "fleetReady accepted)"],
	["fleetReady accepted fresh)", "fleetReady fresh)"],
	[
		"accepted fresh committed confirmed (= result 1)",
		"accepted fresh confirmed (= result 1)",
	],
	[
		"accepted fresh committed confirmed (= result 1)",
		"accepted fresh committed (= result 1)",
	],
	["(= admitted admission)", "true"],
	["(not impl_epoch)", "true"],
	["(not impl_unsafeLoss)", "true"],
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
	strictEqual(verify(proof.replace(from, to)).split("\n")[4], "sat", from);
console.log(
	"Fleet guards authorize the same target, observation, loss window and writer epoch at dispatch",
);
