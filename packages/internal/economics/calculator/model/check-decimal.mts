import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { bind, parse } from "./bind.mts";
import {
	decimalMachine,
	verifyAmountLanguage,
	verifyLanguage,
} from "./language.mts";

const read = (file: string) =>
	readFileSync(new URL(file, import.meta.url), "utf8");
const holes = new Map<string, ts.Node>();
bind(
	parse(`import { addAligned, cashFlow, compareAligned, peakAfter, product, roundingOffset, subtractAligned, takeAvailable, } from "./kernel.js";
const DECIMAL_PATTERN = $language;
const DIVISION_SCALE = $precision;
function powerOfTen(exponent) {
    return $base ** BigInt(exponent);
}
function normalize(coefficient, scale) {
    if (coefficient === 0n)
        return { coefficient: 0n, scale: 0 };
    let normalizedCoefficient = coefficient;
    let normalizedScale = scale;
    while (normalizedScale > 0 && normalizedCoefficient % $modulus === 0n) {
        normalizedCoefficient /= $divisor;
        normalizedScale -= $step;
    }
    return { coefficient: normalizedCoefficient, scale: normalizedScale };
}
export function parseDecimal(value) {
    if (!DECIMAL_PATTERN.test(value) || $forbidden.test(value)) {
        return undefined;
    }
    const negative = value.startsWith("-");
    const unsigned = negative ? value.slice(1) : value;
    const [integer = "", fraction = ""] = unsigned.split(".");
    const coefficient = BigInt(\`\${integer}\${fraction}\`) * (negative ? $minus : $plus);
    return normalize(coefficient, fraction.length);
}
export function decimalFromBigInt(value) {
    return { coefficient: value, scale: 0 };
}
export function formatDecimal(value) {
    const negative = value.coefficient < $threshold;
    const digits = (negative ? -value.coefficient : value.coefficient)
        .toString()
        .padStart(value.scale + $padding, "0");
    const integer = value.scale === 0 ? digits : digits.slice(0, -value.scale);
    const fraction = value.scale === 0 ? "" : \`.\${digits.slice(-value.scale)}\`;
    return \`\${negative ? "-" : ""}\${integer}\${fraction}\`;
}
function align(left, right) {
    const scale = $scale;
    return [
        left.coefficient * powerOfTen($left),
        right.coefficient * powerOfTen($right),
        scale,
    ];
}
export function compareDecimal(left, right) {
    const [leftCoefficient, rightCoefficient] = align(left, right);
    return Number(compareAligned(leftCoefficient, rightCoefficient));
}
export function addDecimal(left, right) {
    const [leftCoefficient, rightCoefficient, scale] = align(left, right);
    return normalize(addAligned(leftCoefficient, rightCoefficient), scale);
}
export function subtractDecimal(left, right) {
    const [leftCoefficient, rightCoefficient, scale] = align(left, right);
    return normalize(subtractAligned(leftCoefficient, rightCoefficient), scale);
}
export function multiplyDecimal(left, right) {
    return normalize(product(left.coefficient, right.coefficient), $product);
}
export function negateDecimal(value) {
    return { coefficient: -value.coefficient, scale: value.scale };
}
export function minDecimal(left, right) {
    const [a, b, scale] = align(left, right);
    return normalize(takeAvailable(a, b), scale);
}
export function maxDecimal(left, right) {
    const [a, b, scale] = align(left, right);
    return normalize(peakAfter(a, b), scale);
}
export function convertedCash(quantity, fx, kind) {
    if (quantity.coefficient < 0n || fx.coefficient <= 0n)
        throw new RangeError("invalid cash conversion");
    return normalize(cashFlow(quantity.coefficient, kind === "charge" ? 1n : -1n, fx.coefficient), quantity.scale + fx.scale);
}
function roundRatio(numerator, denominator, mode) {
    const n = denominator < 0n ? -numerator : numerator;
    const d = denominator < 0n ? -denominator : denominator;
    return (n / d +
        roundingOffset(n % d, d, mode === "ceil" ? 0n : mode === "floor" ? 1n : 2n));
}
export function divideDecimal(left, right) {
    if (right.coefficient === 0n)
        return undefined;
    const numerator = left.coefficient * powerOfTen($quotient);
    const denominator = right.coefficient * powerOfTen(left.scale);
    return normalize(roundRatio(numerator, denominator, "half-up"), DIVISION_SCALE);
}
export function roundDecimalToMultiple(value, multiple, mode) {
    if (multiple.coefficient <= 0n)
        return undefined;
    const numerator = value.coefficient * powerOfTen(multiple.scale);
    const denominator = multiple.coefficient * powerOfTen(value.scale);
    const multiples = roundRatio(numerator, denominator, mode);
    return normalize(multiples * multiple.coefficient, multiple.scale);
}
export const DECIMAL_ZERO = Object.freeze({
    coefficient: 0n,
    scale: 0,
});
`),
	parse(read("../dist/decimal.js")),
	holes,
);
const language = holes.get("$language"),
	forbidden = holes.get("$forbidden");
ok(language && forbidden);
verifyLanguage(language.getText(), forbidden.getText());
const literal = read("DecimalLiteral.smt2").replace(
	/@(base|plus|minus)/g,
	(_, id: string) => {
		const node = holes.get("$" + id);
		ok(node);
		const raw = node.getText();
		ok(/^-?[0-9]+n$/.test(raw));
		return raw.slice(0, -1).replace(/^-([0-9]+)$/, "(- $1)");
	},
);
strictEqual(check(literal), "unsat\nsat\nsat\nsat\nunsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(ite point denominator 10)", "(ite point denominator 1)"],
	["(ite point fraction 0)", "0"],
	["(ite negative (- proofDigits) proofDigits)", "proofDigits"],
	["(=> negative (> magnitude 0))", "true"],
] as const)
	strictEqual(check(literal.replace(from, to)).split("\n")[4], "sat", from);
for (const [from, to] of [
	["(* digits 10)", "(* digits 9)"],
	["(* fraction 10)", "fraction"],
	["(* integer 10)", "integer"],
	["(* denominator 10)", "denominator"],
	["(=> point fractional)", "true"],
] as const)
	strictEqual(check(literal.replace(from, to)).split("\n")[0], "sat", from);
const emitter = parse(read("terms.mts")).statements.find(
	(node) => ts.isFunctionDeclaration(node) && node.name?.text === "decimal",
);
const pattern = parse(`export function decimal(value: string | number) {
 const text = String(value);
 if (!$number.test(text) || $minusZero.test(text))
  throw new Error("nondecimal proof operand");
 const magnitude = text.replace(/^-/, "") + (text.includes(".") ? "" : ".0");
 return text.startsWith("-") ? \`(- \${magnitude})\` : magnitude;
}`).statements[0];
ok(emitter && pattern);
const guards = new Map<string, ts.Node>();
bind(pattern, emitter, guards);
strictEqual(guards.get("$number")?.getText(), language.getText());
strictEqual(guards.get("$minusZero")?.getText(), forbidden.getText());
const amountPattern = read("../data-models/calculator.cue").match(
	/^#Amount:\s*string & =~(".*")$/m,
)?.[1];
ok(amountPattern);
verifyAmountLanguage(
	JSON.parse(amountPattern),
	language.getText(),
	forbidden.getText(),
);
holes.delete("$language");
holes.delete("$forbidden");
const expressions = new Map([
	["Math.max(left.scale, right.scale)", "(ite (> l r) l r)"],
	["Math.min(left.scale, right.scale)", "(ite (< l r) l r)"],
	["scale - left.scale", "(- scale l)"],
	["scale - right.scale", "(- scale r)"],
	["left.scale + right.scale", "(+ l r)"],
	["right.scale + DIVISION_SCALE", "(+ r precision)"],
]);
const definitions = [...holes].map(([id, node]) => {
	const raw = node.getText();
	const expr = /^-?[0-9]+n?$/.test(raw)
		? raw.replace(/n$/, "").replace(/^-([0-9]+)$/, "(- $1)")
		: expressions.get(raw);
	ok(expr, raw);
	return `(define-fun ${id.slice(1)} () Int ${expr})`;
});
function check(script: string) {
	return execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:30"], {
		encoding: "utf8",
		input: script,
	}).trim();
}
const proof = read("Normalization.smt2").replace(
	"; terms",
	definitions.join("\n"),
);
const alphabet = `${proof.split("(check-sat)")[0]}
(declare-const i Int)
(assert (and (>= c 0) (>= i 0)))
(define-fun code () Int (ite (and (> l 0) (= i split)) 46 (+ 48 digit)))
(assert (not (and (not negative) (> split 0)
(or (= code 46) (and (<= 48 code) (<= code 57))))))
(check-sat)`;
strictEqual(check(alphabet), "unsat");
strictEqual(check(alphabet.replace("46 (+ 48", "44 (+ 48")), "sat");
strictEqual(check(proof), "sat\nunsat");
for (const definition of definitions) {
	const faulty = definition.replace(/Int (.*)\)$/, "Int (+ 1 $1))");
	strictEqual(check(proof.replace(definition, faulty)), "sat\nsat", definition);
}
console.log(
	"Decimal normalization, scale alignment, product and division exponent laws proved",
);
const precision = holes.get("$precision")?.getText();
ok(precision && precision === "18");
const ratioScale = read("RatioScale.smt2").replace(
	"@factor",
	String(10n ** BigInt(precision)) + ".0",
);
strictEqual(check(ratioScale), "unsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(* left rPower factor)", "(* left lPower factor)"],
	["(* right lPower)", "(* right rPower)"],
	["(ite division 1000000000000000000.0 1.0)", "1.0"],
	["(distinct right 0)", "true"],
	["(> right 0)", "(distinct right 0)"],
] as const)
	strictEqual(check(ratioScale.replace(from, to)).split("\n")[0], "sat", from);
console.log(
	"Both compiled roundRatio calls preserve the exact scaled decimal ratio",
);
const remainder = proof.split("(check-sat)")[0] + read("SignedRemainder.smt2");
strictEqual(check(remainder), "unsat\nsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(- (div (- c) d))", "(div c d)"],
	["(= rem 0)", "(<= rem 0)"],
	["(trunc divisor)", "(trunc (+ 1 divisor))"],
	["(ite (= c 0) 0", "(ite (= c 0) l"],
	["(ite take (- l step) l)", "l"],
] as const)
	strictEqual(check(remainder.replace(from, to)).split("\n")[0], "sat", from);
console.log(
	"Signed bigint remainder and Euclidean divisibility agree on every normalization step",
);
const textProof =
	proof.slice(0, proof.indexOf("(check-sat)")).replace("QF_NIA", "ALL") +
	read("DecimalText.smt2");
strictEqual(
	check(textProof.replace("(=> (= c 0) (= width 1))", "true")).split("\n")[1],
	"sat",
);
export const decimalTextContext = textProof.slice(
	0,
	textProof.indexOf("(check-sat)"),
);
strictEqual(check(textProof), "sat\nunsat\nsat\nsat\nsat\nunsat\nsat");
for (const [from, to] of [
	["(< i split)", "(<= i split)"],
	["(- i zeros)", "i"],
	["(< i zeros) 0", "(< i zeros) 1"],
	["(ite (< j signWidth) 45", "(ite (< j signWidth) 43"],
	["(point j) 46", "(point j) 44"],
	["(- length signWidth split 1)", "(- length split 1)"],
	["(+ 48 (digitAt", "(+ 49 (digitAt"],
] as const)
	strictEqual(check(textProof.replace(from, to)).split("\n")[1], "sat", from);

export function normalizationConstant(name: "divisor" | "modulus" | "step") {
	const raw = holes.get("$" + name)?.getText();
	ok(raw && /^\d+n?$/.test(raw));
	return raw.replace(/n$/, "");
}
const transfer = read("DecimalReadback.smt2");
const boundary = transfer.indexOf("(declare-const prefix");
ok(boundary > 0);
export const decimalExit = transfer.slice(0, boundary);
const readback = decimalTextContext + transfer;
strictEqual(check(readback), "sat\nunsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(= scaleRead places)", "(= scaleRead 0)"],
	["(* 10 consumed)", "consumed"],
	["(printed (offset position))", "(printed position)"],
	["(ite (= (printed 0) 45) minus plus)", "plus"],
	["(=> (<= position zeros) (= prefix 0))", "true"],
	["canonical (>= prefix 0)", "(>= prefix 0)"],
	["(=> last (= afterRaw magnitude))", "true"],
] as const)
	strictEqual(check(readback.replace(from, to)).split("\n")[1], "sat", from);
console.log(
	"Every canonical signed decimal survives padding, printing and parsing",
);
const keyProof =
	proof.slice(0, proof.indexOf("(check-sat)")).replace("QF_NIA", "ALL") +
	decimalExit +
	read("CanonicalKey.smt2");
strictEqual(check(keyProof), "unsat\nsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	["canonical (or", "true (or"],
	["(distinct (mod other 10) 0)", "true"],
	["(roundTrip other r)", "true"],
	["(signOf key)", "(ite (< x 0) (- 1) 1)"],
	["(scaleOf key)", "s"],
	["(digitsOf key)", "(ite (< x 0) (- x) x)"],
	["(* prior base)", "(+ 1 (* prior base))"],
	["(shifted c left a)", "true"],
	["(shifted other right b)", "true"],
] as const) {
	ok(keyProof.includes(from), from);
	strictEqual(check(keyProof.replace(from, to)).split("\n")[0], "sat", from);
}
console.log("Canonical decimal keys agree exactly with aligned value equality");
const acceptance =
	decimalTextContext + decimalMachine() + read("DecimalAcceptance.smt2");
strictEqual(check(acceptance), "unsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(advance p_initial (printed 0))", "p_initial"],
	["(<= 49 code 57)", "(<= 49 code 56)"],
	["(= position split) (advance", "false (advance"],
	["(printed (- (offset position) 1))", "code"],
	["(or (nonzero position) (= symbol 49))", "(= symbol 49)"],
	["(> n zeros)", "(>= n zeros)"],
	[
		"(accepts afterDigit negative seenDigit)",
		"(accepts afterDigit negative false)",
	],
] as const)
	strictEqual(check(acceptance.replace(from, to)).split("\n")[0], "sat", from);
console.log(
	"Every emitted decimal reaches an accepting parser state after its last digit",
);

const repetition = read("RepeatBounds.smt2");
strictEqual(check(repetition), "unsat" + "\nsat".repeat(4));
for (const [from, to] of [
	["(>= cursor minimum)", "(> cursor minimum)"],
	["(>= cursor minimum)", "true"],
	["(- length 1)", "length"],
	["(or take skip)", "take"],
	["(+ cursor 1)", "(+ cursor 2)"],
	["(- maximum minimum)", "maximum"],
] as const) {
	ok(repetition.includes(from), from);
	strictEqual(check(repetition.replace(from, to)).split("\n")[0], "sat", from);
}
console.log(
	"Required and optional wire transitions accept exactly the declared repetition interval",
);

const automaton = parse(
	ts.transpileModule(read("language.mts"), {
		compilerOptions: {
			target: ts.ScriptTarget.ESNext,
			module: ts.ModuleKind.ESNext,
		},
	}).outputText,
);
const machine = automaton.statements.find(
	(n) => ts.isFunctionDeclaration(n) && n.name?.text === "machine",
);
ok(machine && ts.isFunctionDeclaration(machine) && machine.body);
const traversal = machine.body.statements.find(
	(n) => ts.isFunctionDeclaration(n) && n.name?.text === "closure",
);
const expectedTraversal = parse(`function closure(initial){
const result=new Set(initial);
for(const from of result)
 for(const e of edges[from]??[])
  if($empty) result.add(e.to);
return [...result].sort((a,b)=>a-b);
}`).statements[0];
ok(traversal && expectedTraversal);
const edgeFields = new Map<string, ts.Node>();
bind(expectedTraversal, traversal, edgeFields);
const empty = edgeFields.get("$empty")?.getText();
ok(empty === "!e.symbol" || empty === "e.symbol");
const reachability = read("EpsilonClosure.smt2").replace(
	"@empty",
	empty === "!e.symbol" ? "epsilon" : "(not epsilon)",
);
strictEqual(check(reachability), "unsat" + "\nsat".repeat(5));
for (const [from, to] of [
	["(and edge epsilon (not", "(and edge (not epsilon) (not"],
	["(store ranks target (+ size 1))", "(store ranks source (+ size 1))"],
	["(not (included ranks target))", "true"],
	["(+ size (ite add 1 0))", "size"],
	["(ite finish (+ cursor 1) cursor)", "(+ cursor 1)"],
	["(ite finish 0 (+ offset 1))", "0"],
	["(<= cursor size)", "(< cursor size)"],
	[
		"(=> (and edge epsilon (select closed source)) (select closed target))",
		"true",
	],
] as const) {
	ok(reachability.includes(from), from);
	strictEqual(
		check(reachability.replace(from, to)).split("\n")[0],
		"sat",
		from,
	);
}
console.log(
	"Insertion ordered traversal computes the least epsilon closure of every seed set",
);
