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
(declare-const vacant Bool)
(declare-const record Bool)
(declare-const proof Bool)
(declare-const renewable Bool)
(declare-const gateway Bool)
(declare-const changed Bool)
(assert (not (and owner vacant)))
(define-fun validated () Bool
  (and (<= 0 time) (< time ttl) current proof renewable gateway))
(define-fun suggest () Bool
  (and (or (and owner record) (and vacant (not record))) validated changed))
(define-fun publish () Bool
  (and owner record authorized (= observed approved) validated verified healthy (not changed)))
(push)
(assert publish)
(check-sat)
(pop)
(push)
(assert (and suggest record))
(check-sat)
(pop)
(push)
(assert (and suggest (not record)))
(check-sat)
(pop)
(push)
(assert (and publish
  (or changed (not owner) (not record) (not healthy) (not verified) (not current)
      (not authorized) (< time 0) (>= time ttl) (not (= observed approved))
      (not proof) (not renewable) (not gateway))))
(check-sat)
(pop)
(push)
(assert (and suggest
  (or (not (ite record owner vacant)) (< time 0) (>= time ttl)
      (not current) (not proof) (not renewable) (not gateway) (not changed))))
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
	["owner record authorized", "true record authorized"],
	["owner record authorized", "owner true authorized"],
	["owner record authorized", "owner record true"],
	["(and owner record)", "record"],
	["(and vacant (not record))", "(not record)"],
	["(and owner record)", "owner"],
	["(and vacant (not record))", "vacant"],
	["(<= 0 time)", "true"],
	["(< time ttl) current", "true current"],
	["current proof", "true proof"],
	["current proof", "current true"],
	["renewable gateway", "true gateway"],
	["renewable gateway", "renewable true"],
	["validated changed", "validated true"],
	["(= observed approved)", "true"],
	["validated verified healthy", "validated true healthy"],
	["validated verified healthy", "validated verified true"],
	["healthy (not changed)", "healthy true"],
	["(not private1)", "true"],
	["(> length2 length1)", "(>= length2 length1)"],
] as const;
function verdicts(program: string) {
	const result = execFileSync("z3", ["-in"], {
		input: program,
		encoding: "utf8",
		timeout: 30000,
	});
	const values = result.trim().split(/\s+/u);
	assert.deepEqual(values.slice(0, 3), ["sat", "sat", "sat"]);
	const proofs = values.slice(3);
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
	"3 reachable witnesses, 3 obligations and",
	faults.length,
	"faults checked",
);
