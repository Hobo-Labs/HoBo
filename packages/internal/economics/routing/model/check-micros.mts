import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";

const read = (name: string) =>
	readFileSync(new URL(name, import.meta.url), "utf8");
function run(input: string) {
	return execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:10"], {
		input,
		encoding: "utf8",
	}).trim();
}
const source = ts.createSourceFile(
	"quote.mts",
	read("quote.mts"),
	ts.ScriptTarget.ES2022,
	true,
	ts.ScriptKind.TS,
);
const functions = source.statements.filter(
	(s): s is ts.FunctionDeclaration =>
		ts.isFunctionDeclaration(s) && s.name?.text === "fraction",
);
strictEqual(functions.length, 1);
const conversionBody = functions[0]?.body?.statements;
ok(conversionBody);
const steps = conversionBody.map((s) => s.getText());
const captured = /^const factor = (\d+)n;$/.exec(steps[3] ?? "");
ok(captured?.[1]);
strictEqual(
	steps.slice(0, 3).join("\n"),
	String.raw`ok(/^\d+(\.\d+)?$/.test(s));
const [whole, part = ""] = s.split(".");
ok(whole);`,
);
strictEqual(
	steps.slice(4).join("\n"),
	`const numerator = BigInt(whole + part) * factor;
const scale = 10n ** BigInt(part.length);
return { numerator, scale };`,
);
const entry = source.statements.filter(
	(s): s is ts.FunctionDeclaration =>
		ts.isFunctionDeclaration(s) && s.name?.text === "micros",
);
strictEqual(entry.length, 1);
strictEqual(
	entry[0]?.body?.statements.map((s) => s.getText()).join("\n"),
	`const { numerator, scale } = fraction(s);
strictEqual(numerator % scale, 0n, "fractional micro");
return numerator / scale;`,
);
const precision = read("../../calculator/data-models/calculator.cue").match(
	/^#Amount:.*\{1,(\d+)\}/m,
)?.[1];
ok(precision);
const factor = BigInt(captured[1]);
ok(factor);
const conversion = read("ExactMicros.smt2");
const programs: string[] = [];
const expected: string[] = [];
for (let places = 0; places <= Number(precision); places++) {
	const divisor = 10n ** BigInt(places + 1);
	const common = Math.max(places, 6);
	const program: string = conversion
		.replaceAll("@factor", String(factor))
		.replace("@divisor", String(divisor))
		.replace("@scale", String(10n ** BigInt(places)))
		.replace("@left", String(10n ** BigInt(common - places)))
		.replace("@right", String(10n ** BigInt(common - 6)));
	programs.push(program);
	expected.push("sat", "unsat", "sat", places > 6 ? "sat" : "unsat");
	if (places === 6 || places === Number(precision)) {
		for (const [original, mutant] of [
			["(* numerator 10)", "(* numerator 9)"],
			[`divisor () Int ${divisor}`, "divisor () Int scale"],
			[`(+ padded ${factor})`, "padded"],
		] as const) {
			ok(program.includes(original));
			programs.push(program.replace(original, mutant));
			expected.push("sat", "sat", "sat", places > 6 ? "sat" : "unsat");
		}
	}
	if (places > 6) {
		programs.push(program.replace("(and exact", "(and true"));
		expected.push("sat", "sat", "sat", "sat");
	}
}
const answers = run(programs.join("\n(reset)\n")).split("\n");
strictEqual(answers.length, expected.length);
for (const [index, answer] of expected.entries())
	strictEqual(answers[index], answer, `micro conversion query ${index}`);
console.log(
	"Exact micro conversion agrees with aligned budgets at every pricing scale",
);
