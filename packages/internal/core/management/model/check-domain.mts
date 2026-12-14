import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

const specification = `(set-logic QF_LIA)
(declare-const verified Bool)
(declare-const healthy Bool)
(declare-const current Bool)
(declare-const authorized Bool)
(declare-const approved Int)
(declare-const observed Int)
(declare-const owner Bool)
(declare-const ttl Int)
(declare-const time Int)
(define-fun mutate () Bool (and owner authorized current (< time ttl) (= observed approved)))
(define-fun publish () Bool (and mutate verified healthy))
(push)
(assert publish)
(check-sat)
(pop)
(push)
(assert (and publish (or (not owner) (not healthy) (not verified) (not current) (not authorized) (>= time ttl) (not (= observed approved)))))
(check-sat)
(pop)
(declare-const length1 Int)
(declare-const length2 Int)
(declare-const private1 Bool)
(declare-const private2 Bool)
(define-fun winner1 () Bool (and (> length1 length2) (not private1)))
(define-fun winner2 () Bool (and (> length2 length1) (not private2)))
(assert (or (and winner1 winner2) (and (or winner1 winner2) (= length1 length2)) (and private1 (>= length1 length2) (or winner1 winner2))))
(check-sat)
`;
const faults = [
	["(and owner authorized", "(and true authorized"],
	["(and owner authorized", "(and owner true"],
	["current (< time ttl)", "current true"],
	["(= observed approved)", "true"],
	["(and mutate verified healthy)", "(and mutate true healthy)"],
	["(and mutate verified healthy)", "(and mutate verified true)"],
	["(not private1)", "true"],
	["(> length2 length1)", "(>= length2 length1)"],
] as const;
function verdicts(program: string) {
	const result = execFileSync("z3", ["-in"], {
		input: program,
		encoding: "utf8",
		timeout: 30000,
	});
	const [witness, ...proofs] = result.trim().split(/\s+/u);
	assert.equal(witness, "sat");
	assert.equal(proofs.length, 2);
	assert.ok(proofs.every((p) => p === "sat" || p === "unsat"));
	return proofs;
}
assert.ok(verdicts(specification).every((p) => p === "unsat"));
for (const [guard, replacement] of faults) {
	const mutant = specification.replace(guard, replacement);
	assert.notEqual(mutant, specification);
	assert.ok(verdicts(mutant).includes("sat"), guard);
}
console.log(
	"Reachable witness, 2 obligations and",
	faults.length,
	"faults checked",
);
