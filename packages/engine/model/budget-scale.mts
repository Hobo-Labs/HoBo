import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { compareDecimal, parseDecimal } from "@hobo/economics-calculator";
import { decimalTextContext } from "@hobo/economics-calculator/model/check-decimal";
import { bind, parse } from "@hobo/economics-routing/model/syntax";
import ts from "typescript";
import { observationContexts } from "./mailbox.mts";

const compiledDecimal = await import(
	new URL("decimal.js", import.meta.resolve("@hobo/economics-calculator")).href
);
strictEqual(parseDecimal, compiledDecimal.parseDecimal);
strictEqual(compareDecimal, compiledDecimal.compareDecimal);
const read = (path: string) =>
	readFileSync(new URL(path, import.meta.url), "utf8");
const compare = (source: string) =>
	parse(source).statements.filter(
		(s) => ts.isFunctionDeclaration(s) && s.name?.text === "compareAligned",
	);
const [expected] = compare(
	"export function compareAligned(a,b){return a<b?-1n:a>b?1n:0n;}",
);
const actual = compare(
	read("../../internal/economics/calculator/dist/kernel.js"),
);
ok(expected && actual.length === 1 && actual[0]);
bind(expected, actual[0], new Map());
const context = decimalTextContext.split("(declare-const position Int)")[0];
ok(context?.includes("(define-fun stripping"));
const template = read("BudgetScale.smt2");
const run = (input: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:15"], {
		input,
		encoding: "utf8",
	}).trim();
for (const [places, current] of observationContexts.entries()) {
	const previous = Math.max(places - 1, 0);
	const next = observationContexts[previous];
	ok(next);
	const scale = Math.max(places, 6);
	const left = scale - places,
		right = scale - 6;
	const problem = [
		context,
		current,
		next.replaceAll("wire_", "next_"),
		template
			.replace("@places", String(places))
			.replace("@digits", "6")
			.replaceAll("@previous", String(previous))
			.replace("@leftPower", String(10n ** BigInt(left)))
			.replace("@rightPower", String(10n ** BigInt(right)))
			.replace("@leftPlaces", String(left))
			.replace("@rightPlaces", String(right))
			.replace("@denominator", String(10n ** BigInt(places))),
	].join("\n");
	strictEqual(
		run(problem),
		"unsat\nsat\nsat\nsat\n" + (places ? "sat" : "unsat"),
		String(places),
	);
	if (places === 7)
		for (const [from, to] of [
			["(div c divisor)", "c"],
			["(= next_micros wire_micros)", "true"],
			["(* wire_micros 10)", "wire_micros"],
			["(compiled 0 wire_micros)", "0"],
			["(< a b)", "(<= a b)"],
			["(- l step)", "l"],
		] as const) {
			ok(problem.includes(from));
			strictEqual(run(problem.replace(from, to)).split("\n")[0], "sat", from);
		}
}
console.log(
	observationContexts.length,
	"wire scales preserve full comparison order through zero collapse and every trailing-zero removal",
);
