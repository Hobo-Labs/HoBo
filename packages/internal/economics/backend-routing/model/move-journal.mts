import { ok } from "node:assert/strict";
import { solve } from "./move-binding.mts";

const law = `(set-logic QF_AUFLIA)
(declare-const log (Array Int Int))
(declare-const head Int)
(declare-const prior Int)
(declare-const time Int)
(declare-const now Int)
(declare-const expiry Int)
(declare-const signedRevision Int)
(declare-const selected Int)
(declare-const previous Int)
(declare-const eligible Bool)
(declare-const authorized Bool)
(declare-const persisted Bool)
(declare-const undo Bool)
(declare-const i Int)
(assert (and (<= 0 head 4294967295) (<= 0 i head) (<= 0 time now) (= prior (select log head))))
(define-fun next () Int (+ head 1))
(define-fun chain () Bool (and (= signedRevision next) (= previous prior)))
(define-fun recovery () Bool (and (> head 0) (= selected (select log (- head 1)))))
(define-fun change () Bool (and (< head 4294967295) eligible authorized (< now expiry) chain (or (not undo) recovery) persisted))
(define-fun version () Int (ite change next head))
(define-fun history () (Array Int Int) (ite change (store log next selected) log))
(define-fun current () Int (select history version))
(define-fun replayable () Bool (= signedRevision (+ version 1)))
(push)(assert (and change undo (= head 1) (distinct prior selected)))(check-sat)(pop)
(push)(assert (and change (= head 0)))(check-sat)(pop)
(push)(assert (and (not change) (not persisted) authorized eligible))(check-sat)(pop)
(assert (not (and
 (= (select log i) (select history i))
 (= current (ite change selected prior))
 (=> change (and (not replayable) (= signedRevision version) (= previous (select history (- version 1))) (< now expiry) (<= time now)))
 (=> (and change undo) (= current (select history (- version 2))))
 (=> (not change) (and (= head version) (= history log)))
 (<= head version 4294967295))))
(check-sat)`;
solve(law, "sat\nsat\nsat\nunsat");
for (const [term, change] of [
	["(store log next selected)", "(store log head selected)"],
	["(= signedRevision next)", "true"],
	["(= previous prior)", "true"],
	["(or (not undo) recovery)", "true"],
	["(< head 4294967295)", "true"],
	["(< now expiry)", "true"],
] as const) {
	const mutant = law.replace(term, change);
	ok(mutant !== law);
	solve(mutant.replace(/^\(push\).*$/gm, ""), "sat");
}
