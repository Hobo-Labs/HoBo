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
		ts.isFunctionDeclaration(s) && s.name?.text === "micros",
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
for (let places = 0; places <= Number(precision); places++) {
	const common = Math.max(places, 6);
	const program: string = conversion
		.replace("@factor", String(factor))
		.replace("@scale", String(10n ** BigInt(places)))
		.replace("@left", String(10n ** BigInt(common - places)))
		.replace("@right", String(10n ** BigInt(common - 6)));
	strictEqual(
		run(program),
		places > 6 ? "sat\nunsat\nsat\nsat" : "sat\nunsat\nsat\nunsat",
	);
	if (places > 6)
		strictEqual(
			run(program.replace("(and exact", "(and true")).split("\n")[1],
			"sat",
		);
}
console.log(
	"Exact micro conversion agrees with aligned budgets at every pricing scale",
);
