import { ok, strictEqual, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { bind, parse } from "@hobo/economics-calculator/model/bind";
import ts from "typescript";

const read = (path: string) =>
	readFileSync(new URL(path, import.meta.url), "utf8");
const solve = (input: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:10"], {
		input,
		encoding: "utf8",
	}).trim();
function relation(file: string, name: string, template: string) {
	const tree = parse(read(file));
	const helpers = tree.statements.filter(
		(s) => ts.isFunctionDeclaration(s) && s.name?.text === name,
	);
	const helper = helpers[0];
	ok(helper && helpers.length === 1);
	const parseLookup = (text: string) => {
		const holes = new Map<string, ts.Node>();
		bind(parse(template), parse(text), holes);
		const node = holes.get("$match");
		ok(node && holes.size === 1 && ts.isBinaryExpression(node));
		strictEqual(node.left.getText(), "entry.unit");
		strictEqual(node.right.getText(), "unit");
		const symbol = node.operatorToken.getText();
		ok(symbol === "===" || symbol === "!==");
		return symbol === "===" ? "=" : "distinct";
	};
	const actual = helper.getText();
	for (const [from, to] of [
		[".find(", ".findLast("],
		["entry.unit", "entry.used"],
		["?.used", "?.unit"],
		["?.", "."],
	] as const) {
		ok(actual.includes(from));
		throws(() => parseLookup(actual.replace(from, to)));
	}
	return parseLookup(actual);
}
const proof = read("MeterLookup.smt2")
	.replace(
		"@writer",
		relation(
			"../dist/policy.js",
			"measured",
			"function measured(seen,unit){return seen?.observation.usage.find((entry)=>$match)?.used;}",
		),
	)
	.replace(
		"@router",
		relation(
			"../dist/routing.js",
			"amount",
			"function amount(measurements,unit){return measurements?.find((entry)=>$match)?.used;}",
		),
	);
strictEqual(solve(proof), "unsat\nsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(= (select keys n) wanted)", "(distinct (select keys n) wanted)"],
	["(< prior 0) matches", "true matches"],
	["available (>= writer 0)", "available (> writer 0)"],
	[
		"available (>= writer 0)",
		"available (>= writer 0) (distinct (select readings writer) 0.0)",
	],
	[
		"router () Int (ite empty (- 1) (take (=",
		"router () Int (ite empty (- 1) (take (distinct",
	],
	["(ite empty (- 1) (take", "(ite empty 0 (take"],
	["rows () Int (ite empty 0", "rows () Int (ite empty 1"],
	["(select readings writer)", "(select readings n)"],
	["(ite level 0.0 measured)", "measured"],
	["(and available (>= writer 0))", "(>= writer 0)"],
] as const) {
	ok(proof.includes(from));
	strictEqual(solve(proof.replace(from, to)).split("\n")[0], "sat", from);
}
console.log(
	"Both fleet lookups preserve the first matching meter across absent, zero and repeated readings",
);
