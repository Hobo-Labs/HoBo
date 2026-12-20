import { ok, strictEqual, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { bind, parse } from "./bind.mts";

const source = readFileSync(
	new URL("../dist/manifest.js", import.meta.url),
	"utf8",
);
const expected =
	parse(`import { parseCommercialRequest as commercial, parseComparisonRequest as comparison, parsePlacementComparison as placement, } from "./_generated/cue/data_models/parse.js";
export function withJsonArrays(parser) {
 return (input) => {
  const active = new Set();
  function visit(value) {
   if (!value || Object(value) !== value) return;
   if (active.has(value)) throw new RangeError("cyclic manifest");
   if (Array.isArray(value)) {
    const keys = Object.keys(value);
    if (keys.length !== value.length || keys.some((key,index)=>key !== String(index))) throw new RangeError("invalid manifest array");
   }
   active.add(value);
   for (const child of Object.values(value)) visit(child);
   active.delete(value);
  }
  visit(input);
  return parser(input);
 };
}
export const parseCommercialRequest = withJsonArrays(commercial);
export const parseComparisonRequest = withJsonArrays(comparison);
export const parsePlacementComparison = withJsonArrays(placement);`);
const verify = (text: string) => bind(expected, parse(text), new Map());
verify(source);
for (const [from, to] of [
	["keys.length !== value.length", "false"],
	["key !== String(index)", "false"],
	["visit(child)", "visit(input)"],
	["active.has(value)", "false"],
	["active.delete(value)", "active.clear()"],
	["visit(input);", ""],
	["withJsonArrays(commercial)", "commercial"],
	["withJsonArrays(comparison)", "comparison"],
	["withJsonArrays(placement)", "placement"],
] as const) {
	ok(source.includes(from), from);
	throws(() => verify(source.replace(from, to)), { name: "AssertionError" });
}
const model = readFileSync(new URL("ArrayShape.smt2", import.meta.url), "utf8");
const solve = (input: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:15"], {
		input,
		encoding: "utf8",
	}).trim();
strictEqual(solve(model), "unsat" + "\nsat".repeat(4));
for (const [from, to] of [
	["(or mismatch wrong)", "mismatch"],
	["(or mismatch wrong)", "wrong"],
	["(or (distinct count width) mismatch)", "mismatch"],
	["(or (distinct count width) mismatch)", "(distinct count width)"],
	["(not (select active node))", "true"],
	["(store active node true)", "active"],
	["(store entered node false)", "entered"],
	["(and priorOK childOK)", "priorOK"],
] as const) {
	ok(model.includes(from));
	strictEqual(solve(model.replace(from, to)).split("\n")[0], "sat", from);
}
console.log(
	"Array key coverage, nested validation and active ancestor restoration proved",
);

export const arrayExit =
	"(define-fun arrayExit ((badShape Bool)(parsed Bool)) Bool (and (not badShape) parsed))";
function predicate(name: string) {
	const prefix = "(define-fun " + name + " () Bool ";
	const line = model.split("\n").find((row) => row.startsWith(prefix));
	ok(line);
	ok(line.endsWith(")"));
	return line.slice(prefix.length, -1);
}
ok(
	model.includes(
		"(define-fun entered () (Array Int Bool) (store active node true))",
	),
);
const forest = readFileSync(
	new URL("ArrayForest.smt2", import.meta.url),
	"utf8",
)
	.replace("@visited", predicate("visited"))
	.replace(
		"@proceed",
		predicate("proceed").replace("(select active node)", "cycle"),
	)
	.replace("@exit", arrayExit);
strictEqual(solve(forest), "unsat\nsat\nsat");
for (const [from, to] of [
	["(or live (= i n))", "live"],
	["(or live (= i n))", "true"],
	["(not cycle)", "true"],
	["(not invalid)", "true"],
	["(and priorOK childOK)", "childOK"],
	["(and priorOK childOK)", "priorOK"],
	["(and (not badShape) parsed)", "parsed"],
	["(and (not badShape) parsed)", "(not badShape)"],
] as const) {
	ok(forest.includes(from), from);
	strictEqual(solve(forest.replace(from, to)).split("\n")[0], "sat", from);
}
console.log(
	"Fresh object count decreases at each descent and the wrapper rejects exactly the malformed forests or failed parses",
);
