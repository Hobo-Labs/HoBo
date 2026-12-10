import {
	add,
	eq,
	ge,
	gt,
	Ints,
	lt,
	ne,
	print,
	sat,
	Solver,
	sub,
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
	const [existing, produced, committed] = Ints("existing produced committed");
	await check("appending a complete batch preserves prior count", [ge(existing, 0), ge(produced, 0), eq(committed, add(existing, produced)), lt(committed, existing)], unsat);
	await check("appending a complete batch preserves all new records", [ge(existing, 0), ge(produced, 0), eq(committed, add(existing, produced)), ne(sub(committed, existing), produced)], unsat);
	await check("replacing the queue can discard existing records", [gt(existing, 0), ge(produced, 0), eq(committed, produced), lt(committed, add(existing, produced))], sat);
}
