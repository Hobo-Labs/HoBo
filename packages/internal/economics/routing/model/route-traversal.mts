import { strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { traversal } from "../../calculator/model/traversal.mts";
import { defs } from "./instructions.mts";
import { read } from "./syntax.mts";

const program = read("RouteTraversal.smt2")
	.replace("@operations", defs.join("\n"))
	.replace(/@(successor|open|done|continue)/g, (_, name: string) =>
		traversal(name),
	);
function check(input: string) {
	return execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:30"], {
		input,
		encoding: "utf8",
	}).trim();
}
strictEqual(check(program), `sat\nunsat${"\nsat".repeat(4)}`);
for (const [from, to] of [
	["(< (+ index 1) width)", "(<= (+ index 1) width)"],
	["(< latest 0)", "(<= latest 0)"],
	["(+ index 1)", "(+ index 2)"],
	["(< visits limit)", "(<= visits limit)"],
	["(appendDigit (+ prefix 1) width 0)", "(appendDigit prefix width 0)"],
	["(or (= size count) (> size limit))", "true"],
	["(outcome visits size found)", "(outcome visits visits found)"],
	["(appendDigit prefix width index)", "(* prefix width)"],
] as const)
	strictEqual(check(program.replace(from, to)).split("\n")[1], "sat", from);
console.log(
	"Compiled calculator traversal advances consecutive routing ranks and agrees on the last visit at any width",
);
