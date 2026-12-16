import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { bind, parse } from "./bind.mts";

import { billingDayLanguage } from "./language.mts";

const read = (path: string) =>
	readFileSync(new URL(path, import.meta.url), "utf8");
const holes = new Map<string, ts.Node>();
bind(
	parse(`function monthDays(year,month){
 const leap=$leap;
 return $days;
}
export function utcBillingMonth(nowMs){
 if(!Number.isSafeInteger(nowMs)||nowMs<0)throw new RangeError("invalid billing instant");
 const now=BigInt(nowMs);
 const span=146097n*86400000n;
 const cycle=now/span;
 let left=cycle*span;
 let year=1970n+400n*cycle;
 let month=1;
 for(;;){
 const right=$next;
 if($contains)return {id:\`\${year}-\${String(month).padStart(2,"0")}\`,startsAtMs:Number(left),endsAtMs:Number(right),};
 left=right;
 if(month===12){month=1;year+=1n;}else month+=1;
 }
}
export function isBillingDay(value){
 if($notText)return false;
 if(!$format.test(value))return false;
 const year=BigInt(value.slice(0,4));
 const month=Number(value.slice(5,7));
 const day=BigInt(value.slice(8,10));
 return $date;
}`),
	parse(read("../dist/month.js")),
	holes,
);
const format = holes.get("$format");
ok(format && ts.isRegularExpressionLiteral(format));
billingDayLanguage(format.getText());
holes.delete("$format");
for (const width of [2, 4]) {
	for (let i = 0; i < 10 ** width; i++) {
		const token = String(i).padStart(width, "0");
		strictEqual(Number(token), i);
		strictEqual(BigInt(token), BigInt(i));
	}
}
const atoms = new Map(
	Object.entries({
		'typeof value !== "string"': "(not text)",
		left: "left",
		day: "d",
		month: "m",
		now: "now",
		year: "year",
		leap: "leap",
		right: "right",
		"monthDays(year, month)": "days",
	}),
);
const ops = new Map(
	Object.entries({
		"+": "+",
		"*": "*",
		"%": "mod",
		"===": "=",
		"!==": "distinct",
		"&&": "and",
		"||": "or",
		"<": "<",
		"<=": "<=",
		">=": ">=",
	}),
);
function emit(n: ts.Node): string {
	const atom = atoms.get(n.getText());
	if (atom) return atom;
	if (ts.isNumericLiteral(n) || ts.isBigIntLiteral(n))
		return BigInt(n.getText().replace(/n$/, "")).toString();
	if (ts.isParenthesizedExpression(n)) return emit(n.expression);
	if (ts.isConditionalExpression(n))
		return `(ite ${emit(n.condition)} ${emit(n.whenTrue)} ${emit(n.whenFalse)})`;
	ok(ts.isBinaryExpression(n), n.getText());
	const op = ops.get(n.operatorToken.getText());
	ok(op);
	return `(${op} ${emit(n.left)} ${emit(n.right)})`;
}
const terms = new Map([...holes].map(([k, v]) => [k, emit(v)]));
const proof = read("BillingMonth.smt2").replace(/@(\w+)/g, (_, key: string) => {
	const term = terms.get("$" + key);
	ok(term);
	return term;
});
strictEqual(terms.size, 6);
const solve = (input: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:12"], {
		input,
		encoding: "utf8",
	}).trim();
strictEqual(
	solve(proof),
	"unsat\nsat\nsat\nunsat\nsat\nsat\nunsat\nsat\nsat\nunsat\nsat\nsat",
);
for (const [from, to] of [
	["(mod year 400)", "(mod year 100)"],
	["(distinct (mod year 100) 0)", "true"],
	["(= m 11)", "false"],
	["(* days 86400000)", "days"],
	["(< now right)", "(<= now right)"],
] as const) {
	ok(proof.includes(from), from);
	strictEqual(
		solve(proof.replace(from, to)).split("\n")[
			from.includes("year") || from.includes("m 11") ? 0 : 3
		],
		"sat",
		from,
	);
}
let elapsed = 0;
let index = 0;
const span = 146097n * 86400000n;
for (let year = 1970; year < 2370; year++) {
	const leap = year % 400 === 0 || (year % 100 !== 0 && year % 4 === 0);
	for (const [month, days] of [
		31,
		leap ? 29 : 28,
		31,
		30,
		31,
		30,
		31,
		31,
		30,
		31,
		30,
		31,
	].entries()) {
		strictEqual(index++, 12 * (year - 1970) + month);
		const start = BigInt(elapsed) * 86400000n;
		const end = start + BigInt(days) * 86400000n;
		ok(start < end && end <= span);
		for (let cycle = 0n; cycle <= 713n; cycle++) {
			const left = cycle * span + start;
			if (left > BigInt(Number.MAX_SAFE_INTEGER)) break;
			const right = cycle * span + end;
			strictEqual(BigInt(Number(left)), left);
			strictEqual(BigInt(Number(right)), right);
		}
		elapsed += days;
	}
}
strictEqual(index, 4800);
strictEqual(elapsed, 146097);
console.log(
	"Every safe nonnegative millisecond belongs to exactly one UTC billing month across Gregorian cycles",
);
for (const [from, to] of [
	["(>= m 1)", "true"],
	["(<= m 12)", "true"],
	["(>= d 1)", "true"],
	["(<= d days)", "(< d days)"],
] as const) {
	ok(proof.includes(from));
	strictEqual(solve(proof.replace(from, to)).split("\n")[6], "sat", from);
}
console.log(
	"Four-digit UTC dates match the Gregorian day set over every wire string",
);
for (const [from, to] of [
	["(not text)", "false"],
	["(not text)", "true"],
	["(and reads shaped accepted)", "(and reads accepted)"],
] as const) {
	ok(proof.includes(from));
	strictEqual(solve(proof.replace(from, to)).split("\n")[9], "sat", from);
}
