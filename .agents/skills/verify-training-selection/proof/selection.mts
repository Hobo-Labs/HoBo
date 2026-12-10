import {
	add,
	bor,
	div,
	eq,
	ge,
	gt,
	If,
	Ints,
	le,
	lt,
	ne,
	print,
	Reals,
	sat,
	Solver,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	async function check(name, assumptions, expected) {
		const solver = new Solver();
		solver.add(...assumptions);
		const actual = await solver.check();
		if (ne(actual, expected)) {
			throw new Error(`${name}: expected ${expected}, got ${actual}`);
		}
		print(`${(expected === unsat) ? "Proved" : "Expected counterexample"}: ${name}`);
	}
	const [best, score] = Reals("best score");
	const [previous, current] = Ints("previous current");
	const next_best = If(gt(score, best), score, best);
	const next_index = If(gt(score, best), current, previous);
	await check("keep-best never regresses", [lt(next_best, best)], unsat);
	await check("keep-best is at least the proposal", [lt(next_best, score)], unsat);
	await check("a tie retains the previous candidate", [eq(score, best), ne(next_index, previous)], unsat);
	await check("replacing on ties can select a different candidate", [eq(score, best), ne(current, previous)], sat);
	const [a, b] = Reals("a b");
	const mean = div(add(a, b), 2);
	await check("the mean of two in-range rewards remains in range", [ge(a, 0), le(a, 1), ge(b, 0), le(b, 1), bor(lt(mean, 0), gt(mean, 1))], unsat);
}
