import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { bind, parse } from "./bind.mts";

const read = (file: string) =>
	readFileSync(new URL(file, import.meta.url), "utf8");
const visitor = parse(read("visits.mts")).statements.find(
	(n) => ts.isFunctionDeclaration(n) && n.name?.text === "searchError",
);
ok(visitor && ts.isFunctionDeclaration(visitor) && visitor.body);
const tail = parse(`
if(error instanceof CueConstraintError)return error.definition==="Amount";
if(!(error instanceof RangeError))return false;
return (error.message.startsWith($ref)||error.message.startsWith($value)||$messages.includes(error.message));`);
const guards = new Map<string, ts.Node>();
strictEqual(visitor.body.statements.length, tail.statements.length + 1);
for (const [i, pattern] of tail.statements.entries()) {
	const actual = visitor.body.statements[i + 1];
	ok(actual);
	bind(pattern, actual, guards);
}
function literal(node: ts.Node | undefined) {
	ok(node && ts.isStringLiteral(node));
	ok(/^[a-zA-Z ,0-9:.-]+$/.test(node.text));
	return node.getText();
}
const messages = guards.get("$messages");
ok(messages && ts.isArrayLiteralExpression(messages));
const prefixes = ["$ref", "$value"].map(
	(key) => `(str.prefixof ${literal(guards.get(key))} message)`,
);
const match = (text: string) => `(= message ${text})`;
const accepted = messages.elements.map((node) => match(literal(node)));
const compiled = new Set<string>(),
	admission = new Set<string>(),
	internal = new Set<string>(),
	dynamic = new Set<string>();
const invariants = new Set([
	"missing scenario",
	"missing dispatch rule",
	"missing plan",
	"invalid package size",
	"undefined quantity ratio",
	"invalid cash conversion",
	"invalid scenario cost",
	"undefined risk ratio",
	"empty distribution",
	"commercial score precision exceeded",
	"unit comparison requires positive outcomes",
	"invalid configuration limit",
	"invalid configuration branch",
	"configuration prefix changed during replay",
]);
const searchSites = new Set([
	"journal:empty grant window",
	"journal:empty reference",
	"journal:expected a named base tariff without adjustments",
	"journal:negative metered usage",
	"journal:baseline requires a tariff",
	"journal:nonpositive denominator",
	"journal:inverted valuation limits",
	"journal:invalid posting direction, lifetime or currency exchange",
	"rates:invalid nonnegative amount",
	"rates:unit price needs an exact decimal representation",
	"rates:expected positive rate basis and first band at zero",
	"rates:package requires a single price",
	"rates:bands must be strictly increasing",
	"measurement:rounding requires a multiple",
	"measurement:invalid rounding multiple",
	"measurement:commercial arithmetic precision exceeded",
]);
const preflight = new Set([
	"empty pricing window",
	"duplicate commercial identifier",
	"scenarios require a common decision clock",
	"scenario probabilities must sum to 10000",
	"breach risk requires a budget",
	"unit objective requires an outcome measure",
	"invalid repeating window",
	"percentile requires a rank and only applies to percentile meters",
	"missing identity for unique meter",
	"empty percentile sample",
	"frames must be strictly chronological",
]);
for (const file of [
	"commercial",
	"risk",
	"measurement",
	"journal",
	"rates",
	"interpreter",
	"decimal",
	"configuration-search",
	"funding",
]) {
	function collect(node: ts.Node) {
		if (ts.isThrowStatement(node)) {
			const error = node.expression;
			ok(ts.isNewExpression(error) && error.arguments?.length === 1);

			const text = error.arguments[0];
			ok(text);
			strictEqual(
				error.expression.getText(),
				ts.isStringLiteral(text) &&
					text.text === "configuration prefix changed during replay"
					? "Error"
					: "RangeError",
			);
			if (ts.isTemplateExpression(text)) {
				strictEqual(text.templateSpans.length, 1);
				strictEqual(text.templateSpans[0]?.literal.text, "");
				ok(/^[a-z :]+$/.test(text.head.text));
				ok(file === "measurement" || file === "journal");
				(file === "measurement" ? admission : dynamic).add(
					`(str.prefixof "${text.head.text}" message)`,
				);
				return;
			}
			ok(ts.isStringLiteral(text));
			const term = match(literal(text));
			if (invariants.delete(text.text)) internal.add(term);
			else if (preflight.has(text.text)) admission.add(term);
			else {
				ok(searchSites.delete(`${file}:${text.text}`), text.text);
				compiled.add(term);
			}
			return;
		}
		ts.forEachChild(node, collect);
	}
	const source = parse(read(`../dist/${file}.js`));
	if (file === "funding") {
		const active = source.statements.find(
			(n) => ts.isFunctionDeclaration(n) && n.name?.text === "active",
		);
		ok(active);
		collect(active);
	} else collect(source);
}
strictEqual(invariants.size, 0);
strictEqual(searchSites.size, 0);
strictEqual(admission.size, preflight.size + 1);
strictEqual(dynamic.size, 2);
strictEqual(accepted.length, compiled.size);
const proof = read("RejectionPhase.smt2")
	.replace("@compiled", [...compiled].join(" "))
	.replace("@dynamic", [...dynamic].join(" "))
	.replace("@admission", [...admission].join(" "))
	.replace("@guards", [...internal].join(" "))
	.replace("@prefixes", prefixes.join(" "))
	.replace("@messages", accepted.join(" "));
const check = (input: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:20"], {
		input,
		encoding: "utf8",
	}).trim();
strictEqual(check(proof), `unsat${"\nsat".repeat(5)}`);
for (const term of [...prefixes, ...accepted]) {
	const boundary = proof.indexOf("(define-fun recognized");
	const mutated =
		proof.slice(0, boundary) + proof.slice(boundary).replace(term, "false");
	const sample = term.match(/"[^"]+"/)?.[0];
	ok(sample);
	strictEqual(
		check(
			`${mutated.split("(pop)")[0]?.split("(check-sat)")[0]}(assert (= message ${sample}))(check-sat)`,
		),
		"sat",
		term,
	);
}
console.log(
	compiled.size,
	"compiled search messages and both dynamic prefixes agree with replay and exclude admission and invariant failures",
);
