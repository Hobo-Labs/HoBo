import {
	And,
	Bool,
	env,
	eq,
	exit,
	If,
	Implies,
	Ints,
	Not,
	print,
	sat,
	Solver,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	const [stored, accepted_request, candidate] = Ints("stored accepted_request candidate");
	const [empty, accepted] = [Bool("empty"), Bool("accepted")];
	function invariant(is_empty, identity, was_accepted, accepted_identity) {
		return Implies(was_accepted, And(Not(is_empty), eq(accepted_identity, identity)));
	}
	async function prove(name, assumptions, conclusion) {
		const witness = new Solver();
		witness.add(...assumptions);
		if ((await witness.check()) !== sat) {
			throw new Error(`${name}: assumptions are unsatisfiable or unknown`);
		}
		const solver = new Solver();
		solver.add(...assumptions, Not(conclusion));
		const result = await solver.check();
		if (result !== unsat) {
			print(`FAIL ${name}: ${result}`);
			if (result === sat) {
				print(await solver.model());
			}
			return false;
		}
		print(`PASS ${name}: all identities satisfying the assumptions`);
		return true;
	}
	const state = invariant(empty, stored, accepted, accepted_request);
	const claimed = If(empty, candidate, stored);
	const checks = [await prove("new key has no acknowledged request", [], invariant(true, stored, false, accepted_request)), await prove("atomic claim preserves earlier acknowledgements", [state], invariant(false, claimed, accepted, accepted_request))];
	const guard = [Not(empty)];
	if (env("PROMOTION_PROOF_MUTATION") !== "omit-binding-check") {
		guard.push(eq(candidate, stored));
	}
	checks.push(await prove("acknowledgement matches claimed identity", [state, ...guard], invariant(empty, stored, true, candidate)));
	print("SCOPE: assumes atomic claim and stable identity; not an implementation or external-effect proof");
	exit(checks.every(Boolean) ? 0 : 1);
}
