import { ok, strictEqual, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { bind, parse } from "./bind.mts";

const printSyntax = (text: string) =>
	ts.createPrinter({ removeComments: true }).printFile(parse(text));
const executable = printSyntax(bind.toString());
strictEqual(
	executable,
	printSyntax(`function bind(grammar, implementation, holes) {
 if (ts.isIdentifier(grammar) && grammar.text.startsWith("$")) {
  ok(!holes.has(grammar.text));
  holes.set(grammar.text, implementation);
  return;
 }
 strictEqual(implementation.kind, grammar.kind, implementation.getText());
 const children = implementation.getChildren();
 const pattern = grammar.getChildren();
 strictEqual(children.length, pattern.length);
 if (!children.length) strictEqual(implementation.getText(), grammar.getText());
 for (const [i, part] of pattern.entries()) {
  const child = children[i];
  ok(child);
  bind(part, child, holes);
 }
}`),
);
throws(() => parse("const x = ;"));
const match = (pattern: string, text: string) => {
	const captures = new Map<string, ts.Node>();
	bind(parse(pattern), parse(text), captures);
	return captures;
};
strictEqual(match("x($a,$b);", "x(left,right);").get("$b")?.getText(), "right");
for (const [pattern, text] of [
	["x($a,$a);", "x(left,right);"],
	["x(a,b);", "x(b,a);"],
	["x($a);", "x(a,b);"],
	["x(a+b);", "x(a-b);"],
	["x(1);", "x(2);"],
] as const)
	throws(() => match(pattern, text));

const source = readFileSync(new URL("Binding.smt2", import.meta.url), "utf8");
const proof = source
	.replace(
		"@accept@",
		"(ite hole fresh (and sameKind (= actual arity) (=> leaf sameText)))",
	)
	.replace(
		"@next@",
		"(ite (and hole fresh) (store captures name node) captures)",
	)
	.replace("@progress@", "(and prefix (distinct i mismatch))");
const solve = (input: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:10"], {
		input,
		encoding: "utf8",
	}).trim();
strictEqual(solve(proof), "sat\nunsat\nsat\nsat\nsat\nunsat\nsat\nsat");
for (const [from, to] of [
	["hole fresh", "hole true"],
	["(=> leaf sameText)", "true"],
	["(= actual arity)", "true"],
	["(store captures name node)", "captures"],
	["(distinct i mismatch)", "true"],
	["(and prefix (distinct i mismatch))", "(distinct i mismatch)"],
] as const) {
	ok(proof.includes(from));
	strictEqual(solve(proof.replace(from, to)).split("\n")[1], "sat", from);
}
for (const [from, to] of [
	["(ite (= b (- 1)) a b)", "a"],
	["(compatible (append initial a) b)", "(compatible initial b)"],
	["(compatible initial (append a b))", "(compatible initial a)"],
] as const) {
	ok(proof.includes(from));
	strictEqual(solve(proof.replace(from, to)).split("\n")[5], "sat", from);
}
console.log(
	"Ordered syntax matching preserves every prior capture and rejects collisions across child ranges",
);
