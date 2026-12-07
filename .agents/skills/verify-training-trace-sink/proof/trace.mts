import {
	Array,
	eq,
	Int,
	IntSort,
	ne,
	print,
	sat,
	Select,
	Solver,
	Store,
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
	const heap = Array("heap", IntSort(), IntSort());
	const [source, snapshot, replacement] = [Int("source"), Int("snapshot"), Int("replacement")];
	const changed = ne(Select(Store(heap, source, replacement), snapshot), Select(heap, snapshot));
	await check("editing a separate source cell preserves the snapshot", [ne(source, snapshot), changed], unsat);
	await check("editing an aliased source can alter the snapshot", [eq(source, snapshot), changed], sat);
}
