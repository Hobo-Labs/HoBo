import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { read } from "./routing-syntax.mts";

let checked: string | undefined;
export function verifyUriBlocks(separator: string) {
	strictEqual(separator, ":");
	if (checked === separator) return;
	const widths = new Map<string, number>();
	const lengths = new Set<number>();
	let count = 0;
	for (let i = 0; i <= 0x10ffff; i++) {
		if (i >= 0xd800 && i <= 0xdfff) continue;
		const scalar = String.fromCodePoint(i);
		const block = encodeURIComponent(scalar);
		ok(
			block.length > 0 && !block.includes(separator) && /^[!-~]+$/.test(block),
		);
		const span = block.startsWith("%") ? 3 : 1;
		ok(block.length >= span);
		const header = block.slice(0, span);
		strictEqual(widths.get(header) ?? block.length, block.length);
		widths.set(header, block.length);
		lengths.add(block.length);
		strictEqual(decodeURIComponent(block), scalar);
		count++;
	}
	strictEqual(count, 1112064);
	deepStrictEqual(lengths, new Set([1, 3, 6, 9, 12]));
	const guards = read("BackfillKeys.smt2").match(/\(distinct h \d+\)/g);
	ok(guards && guards.length === 2 && guards[0] === guards[1]);
	const guard = guards[0];
	ok(guard);
	const proof = read("UriBlocks.smt2")
		.replace("@separator", separator)
		.replace("@guard", guard);
	const check = (input: string) =>
		execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:10"], {
			input,
			encoding: "utf8",
		})
			.trim()
			.split("\n");
	deepStrictEqual(check(proof), [
		"unsat",
		"unsat",
		"unsat",
		"unsat",
		"unsat",
		"sat",
		"sat",
		"sat",
		"unsat",
		"sat",
	]);
	for (const [from, to, index] of [
		[guard, "(distinct h 37)", 8],
		["(safe key)", "true", 8],
		["(safe block)", "true", 1],
		["(safe rest)", "true", 1],
		["(>= (str.len block) 3)", "true", 2],
		["(= (width (header block)) (str.len block))", "true", 3],
		["(= (decode block) scalar)", "true", 3],
		["(str.substr code size (str.len code))", "code", 4],
	] as const)
		strictEqual(check(proof.replace(from, to))[index], "sat", from);
	checked = separator;
	console.log(
		"All Unicode scalar encodings have unambiguous headers and preserve the backfill delimiter invariant",
	);
}
