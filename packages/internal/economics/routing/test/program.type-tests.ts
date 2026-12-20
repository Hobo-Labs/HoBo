import { evaluate, type Predicate, type Program } from "../src/program.js";

export function registerContracts(p: Program) {
	const flag = p.all([p.input(2), p.literal(true)]);
	const amount = p.times(flag, p.literal(100));
	const rule: Predicate = p.not(p.within(amount, p.literal(200)));
	// @ts-expect-error
	p.plus(1n, amount);
	// @ts-expect-error
	p.literal(amount);
	// @ts-expect-error
	p.not(p.input(3));
	// @ts-expect-error
	p.not(amount);
	// @ts-expect-error
	p.not(p.plus(flag, rule));
	// @ts-expect-error
	evaluate(p.code, [])(evaluate(p.code, [])(rule));
	return rule;
}
