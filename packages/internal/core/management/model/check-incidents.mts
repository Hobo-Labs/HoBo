import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

const specification = `(set-logic QF_LIA)
(declare-const now Int)
(declare-const at Int)
(declare-const through Int)
(declare-const seq Int)
(declare-const head Int)
(declare-const cursor Int)
(declare-const ordinal Int)
(declare-const retained Int)
(declare-const capacity Int)
(declare-const verified Bool)
(declare-const allowed Bool)
(declare-const sameProject Bool)
(declare-const sameRevision Bool)
(declare-const deployed Bool)
(declare-const complete Bool)
(define-fun visible () Bool (and allowed sameProject (<= seq through)))
(define-fun usable () Bool (and visible verified deployed complete sameRevision (<= at now) (<= (- now at) 60000)))
(define-fun accept () Bool (> ordinal head))
(define-fun countAfter () Int (ite (and accept (< retained capacity)) (+ retained 1) retained))
(define-fun newHead () Int (ite accept ordinal head))
(assert (and (>= retained 0) (<= retained capacity) (> capacity 0)))
(push)
(assert (and usable accept))
(check-sat)
(pop)
(push)
(assert (and usable (or (> seq through) (not allowed) (not sameRevision) (not sameProject) (not complete) (not verified) (> at now) (> (- now at) 60000))))
(check-sat)
(pop)
(push)
(assert (or (< newHead head) (> countAfter capacity) (and (<= ordinal head) (> countAfter retained))))
(check-sat)
(pop)
(push)
(assert (and (> ordinal cursor) (not (= ordinal (+ cursor 1))) (not (> ordinal (+ cursor 1)))))
(check-sat)
(pop)
`;
const faults = [
	["(and allowed sameProject", "(and true sameProject"],
	["(and allowed sameProject", "(and allowed true"],
	[
		"(and visible verified deployed complete sameRevision",
		"(and visible verified deployed complete true",
	],
	["(<= (- now at) 60000)", "true"],
	["(ite accept ordinal head)", "ordinal"],
	["(and accept (< retained capacity))", "accept"],
	["(not (= ordinal (+ cursor 1)))", "true"],
] as const;
function verdicts(program: string) {
	const result = execFileSync("z3", ["-in"], {
		input: program,
		encoding: "utf8",
		timeout: 30000,
	});
	const [witness, ...proofs] = result.trim().split(/\s+/u);
	assert.equal(witness, "sat");
	assert.equal(proofs.length, 3);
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
	"Reachable witness, 3 obligations and",
	faults.length,
	"faults checked",
);
