import {
	add,
	eq,
	ge,
	gt,
	Ints,
	le,
	lt,
	ne,
	print,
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
	const [size, scanned, bad] = Ints("size scanned bad");
	const base = [ge(size, 1), ge(scanned, 0), le(scanned, size), ge(bad, 1), le(bad, size)];
	await check("a completed successful scan cannot contain an invalid page", add(base, [eq(scanned, size), gt(bad, scanned)]), unsat);
	await check("a partial successful scan may still contain a later invalid page", add(base, [lt(scanned, size), gt(bad, scanned)]), sat);
}
