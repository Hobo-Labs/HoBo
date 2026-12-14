import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const proof = readFileSync(
	new URL("SharedCapacity.smt2", import.meta.url),
	"utf8",
);
function check(input: string, expected: string) {
	const result = execFileSync("z3", ["-in", "-T:15"], {
		encoding: "utf8",
		input,
	}).trim();
	if (result !== expected) throw new Error(result);
}
const expected = "sat\nunsat\n".repeat(4).trim();
check(proof, expected);
for (const [guard, index] of [
	["(<= projected cap)", 0],
	["(= live snapshot)", 1],
	["(not busy)", 2],
	["(<= ask own)", 3],
] as const) {
	const mutant = expected.split("\n");
	mutant[index * 2 + 1] = "sat";
	check(proof.replace(guard, "true"), mutant.join("\n"));
}
console.log(
	"Shared capacity: 4 satisfiable premises, 4 unsatisfiable counterexample searches, 4 mutants exposed.",
);
