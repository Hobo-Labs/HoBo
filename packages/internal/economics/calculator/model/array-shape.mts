import { ok, strictEqual, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { bind, parse } from "./bind.mts";

const source = readFileSync(
	new URL("../dist/manifest.js", import.meta.url),
	"utf8",
);
const expected =
	parse(`import { parseCommercialRequest as commercial, parseComparisonRequest as comparison, } from "./_generated/cue/data_models/parse.js";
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
export const parseComparisonRequest = withJsonArrays(comparison);`);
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
