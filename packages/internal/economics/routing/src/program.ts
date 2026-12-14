import { equal, peak, plus, times, within } from "./kernel.js";

const kernel = { plus, times, peak, within, equal };
export type Instruction =
	| { op: "literal"; value: bigint }
	| { op: "input"; slot: number; width: number }
	| { op: keyof typeof kernel; a: number; b: number };
export class Program {
	readonly code: Instruction[] = [];
	readonly widths: number[] = [];
	private put(i: Instruction) {
		return this.code.push(i) - 1;
	}
	literal(x: bigint | number | boolean | string) {
		return this.put({ op: "literal", value: BigInt(x) });
	}
	input(width: number) {
		return this.put({ op: "input", width, slot: this.widths.push(width) - 1 });
	}
	plus(a: number, b: number) {
		return this.put({ op: "plus", a, b });
	}
	times(a: number, b: number) {
		return this.put({ op: "times", a, b });
	}
	peak(a: number, b: number) {
		return this.put({ op: "peak", a, b });
	}
	within(a: number, b: number) {
		return this.put({ op: "within", a, b });
	}
	equal(a: number, b: number) {
		return this.put({ op: "equal", a, b });
	}
	sum(xs: number[]) {
		return xs.reduce((a, b) => this.plus(a, b), this.literal(0));
	}
	all(xs: number[]) {
		return xs.reduce((a, b) => this.times(a, b), this.literal(1));
	}
	not(x: number) {
		return this.equal(x, this.literal(0));
	}
}
type Algebra<T> = {
	literal: (x: bigint) => T;
	input: (slot: number, width: number) => T;
} & Record<keyof typeof kernel, (a: T, b: T) => T>;
export function interpret<T>(
	code: readonly Instruction[],
	algebra: Algebra<T>,
) {
	const registers: T[] = [];
	function read(index: number) {
		const value = registers[index];
		if (value === undefined) throw new RangeError("unbound register");
		return value;
	}
	for (const i of code) {
		if (i.op === "literal") registers.push(algebra.literal(i.value));
		else if (i.op === "input") registers.push(algebra.input(i.slot, i.width));
		else registers.push(algebra[i.op](read(i.a), read(i.b)));
	}
	return read;
}
export function evaluate(
	code: readonly Instruction[],
	choices: readonly number[],
) {
	return interpret<bigint>(code, {
		...kernel,
		literal: (value) => value,
		input(slot, width) {
			const x = choices[slot];
			if (x === undefined || !Number.isInteger(x) || x < 0 || x >= width)
				throw new RangeError("invalid choice");
			return BigInt(x);
		},
	});
}
