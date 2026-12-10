import {
	And,
	at,
	Bool,
	eq,
	Implies,
	ne,
	Not,
	Or,
	print,
	range,
	sat,
	Solver,
	String,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	const [bound, returned, stored] = ["bound", "returned", "stored"].map((name) => String(name));
	const [expected, actual_return, actual_store] = ["expected", "actual_return", "actual_store"].map((name) => String(name));
	const [claimed, accepted] = [Bool("claimed"), Bool("accepted")];
	const guards = [eq(returned, bound), eq(stored, bound), And(Or(eq(actual_return, ""), eq(actual_return, expected)), Or(eq(actual_store, ""), eq(actual_store, expected))), eq(actual_return, actual_store), Implies(claimed, And(eq(actual_return, expected), eq(actual_store, expected)))];
	const names = ["returned quote", "stored quote", "execution domain", "execution agreement", "known claim"];
	const property = And(...guards);
	async function check(omitted = undefined) {
		const solver = new Solver();
		solver.add(ne(expected, ""));
		solver.add(accepted);
		solver.add(Implies(accepted, And(...guards.entries().filter(([i, guard]) => ne(i, omitted)).map(([i, guard]) => guard))));
		solver.add(Not(property));
		const result = await solver.check();
		const wanted = (omitted === undefined) ? unsat : sat;
		if (ne(result, wanted)) {
			throw new Error(`expected ${wanted}, got ${result} for ${omitted}`);
		}
		print((omitted === undefined) ? "Proved: captured uncertainty binding" : `Expected counterexample: missing ${at(names, omitted)}`);
	}
	await check();
	for (const i of range(guards.length)) {
		await check(i);
	}
}
