import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { bind, parse } from "./bind.mts";
import { firstFailure } from "./commercial-admission.mts";
import {
	decimalBounds,
	precisionPredicate,
	removeBlock,
} from "./precision.mts";
import { exactPrice, scaledPrice } from "./terms.mts";

const check = (input: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:15"], {
		input,
		encoding: "utf8",
	}).trim();
const proof = readFileSync(
	new URL("./CertificatePrecision.smt2", import.meta.url),
	"utf8",
);
strictEqual(check(proof), "sat\nunsat\nunsat\nunsat\nunsat\nsat\nsat");
const step = `(set-logic QF_NIA)
(declare-const n Int)(declare-const f Int)(declare-const q Int)
(assert (and (> f 0) (>= n 0)))
(define-fun out () Int ${removeBlock("n", "f")})
(assert (or (and (= n (* f q)) (distinct out q))
 (and (distinct (mod n f) 0) (distinct out n))))(check-sat)`;
strictEqual(check(step), "unsat");
for (const [a, b] of [
	["(div n f)", "n"],
	["(mod n f)", "0"],
] as const)
	strictEqual(check(step.replace(a, b)), "sat");
const limit = 10n ** 1024n;
const cases: string[] = [];
for (const scale of [
	0, 1, 2, 3, 4, 5, 8, 9, 16, 17, 32, 33, 64, 65, 128, 129, 256, 257, 511, 512,
	513,
]) {
	for (const coefficient of [
		1n,
		limit - 1n,
		limit + 1n,
		-limit - 1n,
		1n - limit,
	]) {
		const magnitude = coefficient < 0n ? -coefficient : coefficient;
		const value = `(/ ${magnitude}.0 ${10n ** BigInt(scale)}.0)`;
		cases.push(
			`(distinct (commercialPrecision ${coefficient < 0n ? `(- ${value})` : value}) ${magnitude < limit && scale <= 512})`,
		);
	}
}
const boundaries = `(set-logic ALL)\n${precisionPredicate}\n(assert (or ${cases.join(" ")} (commercialPrecision ${limit}.0) (not (commercialPrecision 0.0))))(check-sat)`;
strictEqual(check(boundaries), "unsat");
strictEqual(check(boundaries.replace("(is_int scaled)", "true")), "sat");
console.log(
	"Commercial precision certificates preserve canonical magnitude and fractional scale",
);

const magnitude = readFileSync(
	new URL("./PrecisionBounds.smt2", import.meta.url),
	"utf8",
);
strictEqual(check(magnitude), "sat\nunsat");
for (const [a, b] of [
	["(* 10 maximum)", "maximum"],
	["(* a b)", "maximum"],
	["(ite (> a b) a b)", "a"],
] as const)
	strictEqual(check(magnitude.replace(a, b)), "sat\nsat");

const bounds = decimalBounds();
const near = "9".repeat(1024);
const fine = `0.${"1".repeat(512)}`;
for (const [id, term, expected] of [
	["a", near, true],
	["b", fine, true],
	["c", `${near}0`, false],
	["d", "(+ a 1)", false],
	["e", "(* b 0.1)", false],
	["f", "(ite true a b)", false],
	["g", "(ite true 1 c)", false],
	["h", "(/ 1 3)", false],
	["i", "(larger 1 h)", false],
	["j", "(- a)", true],
	["k", "(* (+ 10 4) (ite false 0.5 1))", true],
] as const) {
	bounds.record(id, term);
	strictEqual(bounds.certified(id), expected, id);
}

const code = ts.createSourceFile(
	"precision.mts",
	readFileSync(new URL("./precision.mts", import.meta.url), "utf8"),
	ts.ScriptTarget.ES2022,
	true,
	ts.ScriptKind.TS,
);
const registry = code.statements.find(
	(n) => ts.isFunctionDeclaration(n) && n.name?.text === "decimalBounds",
);
ok(registry && ts.isFunctionDeclaration(registry) && registry.body);
const skeleton = ts.createSourceFile(
	"pattern.mts",
	`function decimalBounds(){
 const known=new Map<string, Estimate>();
 function record(id: string,formula: string){
  if (known.has(id)) throw new Error("duplicate precision symbol");
  const tokens=formula.match(/[()]|[^()\\s]+/g) ?? [];
  let cursor=0;
  function read(): Estimate {
			const token = tokens[cursor++];
			if (!token) throw new Error("missing proof term");
			if (token !== "(") {
				if (!/^\\d+(\\.\\d+)?$/.test(token)) return known.get(token);
				const [whole, fraction] = token.split(".");
				return { whole: whole?.length ?? 1, scale: fraction?.length ?? 0 };
			}
			const op = tokens[cursor++];
			const args: Estimate[] = [];
			while (tokens[cursor] !== ")") args.push(read());
			cursor++;
			if (op === "ite" && args.length === 3)
				return combine(op, args[1], args[2]);
			if (
				op &&
				["*", "+", "-", "larger", "smaller"].includes(op) &&
				args.length
			)
				return args.reduce((a, b) => combine(op, a, b));
			return undefined;
		}
  const estimate=read();
  if(cursor!==tokens.length) throw new Error("trailing proof term");
  known.set(id,estimate && estimate.scale <= $places && estimate.whole+estimate.scale <= $digits ? estimate : undefined,);
 }
 return {record, certified:(id:string)=>known.get(id)!==undefined};
}`,
	ts.ScriptTarget.ES2022,
	true,
	ts.ScriptKind.TS,
).statements[0];
ok(skeleton && ts.isFunctionDeclaration(skeleton) && skeleton.body);
const limits = new Map<string, ts.Node>();
bind(skeleton.body, registry.body, limits);
const ledger = readFileSync(
	new URL("./PrecisionRegister.smt2", import.meta.url),
	"utf8",
).replace(/@(places|digits)/g, (_, id: string) => {
	const n = limits.get("$" + id);
	ok(n && ts.isNumericLiteral(n));
	return n.getText();
});
strictEqual(check(ledger), "unsat\nsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(ite used known", "(ite false known"],
	["(ite admitted 2 1)", "(ite admitted 2 0)"],
	["(store known id", "(store known probe"],
	["(and estimate (<= scale 512)", "(and true (<= scale 512)"],
	["(<= scale 512)", "(<= scale 513)"],
	["(<= (+ whole scale) 1024)", "(<= (+ whole scale) 1025)"],
] as const)
	strictEqual(check(ledger.replace(from, to)).split("\n")[0], "sat", from);
console.log(
	"Fresh precision certificates preserve every prior registration and reject reuse",
);
const transfer = code.statements.find(
	(n) => ts.isFunctionDeclaration(n) && n.name?.text === "combine",
);
ok(transfer && ts.isFunctionDeclaration(transfer) && transfer.body);
const template = parse(`function combine(op,left,right){
 if (!left || !right) return;
 if (op==="*") return {whole:$product,scale:$fraction};
 const carry=op==="+"||op==="-"?$carry:0;
 return {whole:$whole,scale:$scale,};
}`).statements[0];
ok(template && ts.isFunctionDeclaration(template) && template.body);
const captures = new Map<string, ts.Node>();
bind(template.body, transfer.body, captures);
const inputs = new Map(
	Object.entries({
		"left.whole": "a",
		"right.whole": "b",
		"left.scale": "l",
		"right.scale": "r",
		carry: "carry",
	}),
);
function emit(n: ts.Node): string {
	const name = inputs.get(n.getText());
	if (name) return name;
	if (ts.isNumericLiteral(n)) return n.getText();
	if (
		ts.isCallExpression(n) &&
		n.expression.getText() === "Math.max" &&
		n.arguments.length === 2
	)
		return `(max2 ${n.arguments.map(emit).join(" ")})`;
	ok(
		ts.isBinaryExpression(n) &&
			n.operatorToken.kind === ts.SyntaxKind.PlusToken,
	);
	return `(+ ${emit(n.left)} ${emit(n.right)})`;
}
const digits = `(set-logic QF_LIA)
(declare-const a Int)(declare-const b Int)(declare-const l Int)(declare-const r Int)
(declare-const add Bool)
(assert (and (>= a 0) (>= b 0) (>= l 0) (>= r 0)))
(define-fun max2 ((x Int)(y Int)) Int (ite (< x y) y x))
(define-fun carry () Int (ite add @carry 0))
(assert (not (and (= @product (+ a b)) (= @fraction (+ l r))
 (= @whole (+ (max2 a b) (ite add 1 0))) (= @scale (max2 l r)))))
(check-sat)`;
function verifyDigits(fault?: string) {
	return check(
		digits.replace(/@(\w+)/g, (_, name: string) => {
			const node = captures.get(`$${name}`);
			ok(node);
			return name === fault ? "0" : emit(node);
		}),
	);
}
strictEqual(verifyDigits(), "unsat");
for (const key of captures.keys())
	strictEqual(verifyDigits(key.slice(1)), "sat", key);
const widths = readFileSync(
	new URL("./PrecisionReader.smt2", import.meta.url),
	"utf8",
).replace(/@(\w+)/g, (_, name: string) => {
	const n = captures.get("$" + name);
	ok(n, name);
	return emit(n);
});
strictEqual(check(widths), "unsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(* 1024 width)", "(* 1023 width)"],
	["(+ leftWidth rightWidth)", "leftWidth"],
	["(max2 l r)", "(+ l r 1)"],
	["(+ a b)", "(+ a b 1)"],
	["(ite add 1 0)", "(ite add 2 0)"],
	["9007199254740991", "4294967295"],
] as const)
	strictEqual(check(widths.replace(from, to)).split("\n")[0], "sat", from);
console.log(
	"Precision reader digit counts and final sums are exact for every expression width",
);
const tariff = readFileSync(
	new URL("./TariffWitness.smt2", import.meta.url),
	"utf8",
)
	.replace("@power", `1${"0".repeat(512)}.0`)
	.replace("@quotient", scaledPrice("price", "per"))
	.replace("@exact", exactPrice("(+ q residual)"));
strictEqual(check(tariff), "sat\nunsat\nsat\nunsat\nsat\nsat");
strictEqual(
	check(tariff.replace(scaledPrice("price", "per"), "(/ price per)")).split(
		"\n",
	)[1],
	"sat",
);
for (const [from, to] of [
	["(is_int (+ q residual))", "true"],
	["(and prefix increasing exact)", "exact"],
] as const)
	strictEqual(check(tariff.replace(from, to)).split("\n")[3], "sat", from);

const amount = readFileSync(
	new URL("../data-models/calculator.cue", import.meta.url),
	"utf8",
).match(/^#Amount:.*\{0,(\d+)\}.*\{1,(\d+)\}/m);
ok(amount);
const places = BigInt(amount[2] ?? "");
const prefix = readFileSync(
	new URL("./AdmissionPrefix.smt2", import.meta.url),
	"utf8",
)
	.replace("@advance", firstFailure("prior", "bad", "failure"))
	.replace("@whole", String(10n ** (BigInt(amount[1] ?? "") + 1n)))
	.replaceAll("@places", String(places))
	.replace("@productScale", String(10n ** (2n * places)))
	.replace("@stepScale", String(10n ** places))
	.replaceAll("@limit", String(limit));
strictEqual(check(prefix), "sat\nunsat\nsat\nsat\nsat\nsat\nunsat");
strictEqual(
	check(prefix.replaceAll(String(limit), "10")).split("\n")[6],
	"sat",
);
for (const [from, to] of [
	["(= prior 0)", "true"],
	["(ite appended now last)", "last"],
	["(> t (- now span))", "(>= t (- now span))"],
] as const)
	strictEqual(check(prefix.replace(from, to)).split("\n")[1], "sat", from);
const comparison = readFileSync(
	new URL("./ComparisonFailure.smt2", import.meta.url),
	"utf8",
);
strictEqual(check(comparison), "sat\nunsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(ite available", "(ite true"],
	["(not negative)", "true"],
	["(= funding 0)", "true"],
	["(and wallet (= funding 3))", "(= funding 3)"],
] as const)
	strictEqual(check(comparison.replace(from, to)).split("\n")[1], "sat", from);

const grid = readFileSync(
	new URL("./PrecisionGrid.smt2", import.meta.url),
	"utf8",
).replace(/@(scale|fraction)/g, (_, name: string) => {
	const n = captures.get("$" + name);
	ok(n);
	return emit(n);
});
strictEqual(check(grid), "unsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(max2 l r)", "l"],
	["(+ l r)", "(max2 l r)"],
	["(* 10 (* unit gap))", "(* unit gap)"],
	["(ite (< l r) gap 1)", "1"],
	["(ite (< r l) gap 1)", "1"],
	["(+ alignedX alignedY)", "(- alignedX alignedY)"],
	["(- alignedX alignedY)", "(+ alignedX alignedY)"],
	["(ite branch alignedX alignedY)", "alignedX"],
	["(* (- x) rightUnit)", "(* x rightUnit)"],
	["(* (* x y) both)", "(* (* x y) denominator)"],
] as const) {
	ok(grid.includes(from), from);
	strictEqual(check(grid.replace(from, to)).split("\n")[0], "sat", from);
}
console.log(
	"Extracted decimal scales preserve exact signed coefficients across arithmetic and selection",
);
