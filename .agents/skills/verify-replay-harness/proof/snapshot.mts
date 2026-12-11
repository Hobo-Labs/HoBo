import {
	add,
	at,
	Bool,
	eq,
	Implies,
	ne,
	Not,
	print,
	sat,
	Solver,
	String,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	const [captured, selected, reported] = [String("captured"), String("selected"), String("reported")];
	const [event, live, replay, read_set] = [String("event"), String("live"), String("replay"), String("read_set")];
	const [owned, included] = [Bool("owned"), Bool("included")];
	const guards = [eq(selected, captured), eq(reported, captured), eq(live, event), eq(replay, event), eq(read_set, event), Implies(owned, included)];
	const claims = [eq(selected, reported), eq(live, replay), eq(live, read_set), Implies(owned, included)];
	async function check(name, assumptions, claim, expected) {
		const solver = new Solver();
		solver.add(...assumptions, Not(claim));
		const actual = await solver.check();
		if (ne(actual, expected)) {
			throw new Error(`${name}: expected ${expected}, got ${actual}`);
		}
		print(`${(expected === unsat) ? "Proved" : "Expected counterexample"}: ${name}`);
	}
	for (const [label, claim] of (["target", "folds", "read set", "own entry"].map((item, index) => [item, at(claims, index)]))) {
		await check(`${label} snapshot`, guards, claim, unsat);
	}
	for (const [guard, claim] of [[1, 0], [3, 1], [4, 2], [5, 3]]) {
		await check(`missing snapshot guard ${guard}`, add(guards.slice(0, guard), guards.slice(add(guard, 1))), at(claims, claim), sat);
	}
}
