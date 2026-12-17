import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";
export const forecastPattern = `function nonnegative(value) {
 if(!Number.isSafeInteger(value)||value<0)throw new RangeError("unsafe forecast input");
 return BigInt(value);
}
function ceiling(n,d){return $forecastCeiling;}
export function forecastUsage(input){
 const elapsed=nonnegative(input.elapsedMs);
 if(!elapsed)throw new RangeError("empty observation window");
 const remaining=nonnegative(input.remainingMs);
 const prior=wireDecimal(input.spent);
 const load=wireDecimal(input.workload);
 const places=Math.max(prior.scale,load.scale);
 const radix=10n**BigInt(places);
 const divisor=$forecastDivisor;
 const spent=units(prior,places);
 const workload=units(load,places);
 const included=nonnegative(input.included)*radix;
 const {level,whole}=input;
 const raw=$forecastRaw;
 const count=ceiling(raw,divisor);
 const billed=$forecastBilled;
 const extra=$forecastExtra;
 const rate=$forecastRate;
 const left=$forecastLeft;
 const runsOut=$forecastRuns;
 const fraction=included===0n?raw>0n?Number.POSITIVE_INFINITY:0:project({coefficient:raw,scale:0},elapsed*included);
 return {count,runsOut,fraction,windowMs:elapsed,places,excessTime:$forecastClamp,};
}
export function forecastCostMicros(elapsedMs,feeMicros,lines){
 const elapsed=nonnegative(elapsedMs);
 if(!elapsed)throw new RangeError("empty observation window");
 const fee=nonnegative(feeMicros);
 let total={coefficient:$forecastFixed,scale:0};
 for(const line of lines){
 if($forecastMismatch)throw new RangeError("forecast window mismatch");
 if(line.excessTime<0n)throw new RangeError("negative forecast overage");
 if(!Number.isSafeInteger(line.places)||line.places<0||line.places>346)throw new RangeError("invalid forecast scale");
 const price=wireDecimal(line.priceMicros);
 total=addDecimal(total,{coefficient:$forecastProduct,scale:$forecastLineScale,});
 }
 return ceiling(total.coefficient,elapsed*10n**BigInt(total.scale));
}
export function forecastHeadroomMs(horizonMs,factor){
 const horizon=nonnegative(horizonMs);
 const multiplier=wireDecimal(factor);
 if(factor<1)throw new RangeError("invalid headroom multiplier");
 return ceiling($forecastHeadroom,10n**BigInt(multiplier.scale));
}`;
const atoms = new Map(
	Object.entries({
		horizon: "horizon",
		"multiplier.coefficient": "multiplier",
		n: "n",
		d: "d",
		level: "level",
		whole: "whole",
		elapsed: "elapsed",
		divisor: "divisor",
		radix: "radix",
		"price.scale": "priceScale",
		"line.places": "places",
		spent: "spent",
		workload: "workload",
		remaining: "remaining",
		raw: "raw",
		count: "count",
		billed: "billed",
		included: "included",
		extra: "extra",
		left: "left",
		rate: "rate",
		fee: "fee",
		"line.windowMs": "window",
		"line.excessTime": "excess",
		"price.coefficient": "price",
		"0n": "0",
		"1n": "1",
		undefined: "(- 1)",
	}),
);
const ops = new Map(
	Object.entries({
		"+": "+",
		"-": "-",
		"*": "*",
		"/": "div",
		"<=": "<=",
		">": ">",
		"===": "=",
		"!==": "distinct",
	}),
);
function emit(n: ts.Node): string {
	const atom = atoms.get(n.getText());
	if (atom) return atom;
	if (ts.isParenthesizedExpression(n)) return emit(n.expression);
	if (ts.isConditionalExpression(n))
		return `(ite ${emit(n.condition)} ${emit(n.whenTrue)} ${emit(n.whenFalse)})`;
	ok(ts.isBinaryExpression(n), n.getText());
	const op = ops.get(n.operatorToken.getText());
	ok(op);
	return `(${op} ${emit(n.left)} ${emit(n.right)})`;
}
export function forecast(holes: Map<string, ts.Node>) {
	const file = readFileSync(new URL("Forecast.smt2", import.meta.url), "utf8");
	const terms = new Map<string, string>();
	const proof = file.replace(/@(\w+)/g, (_, name: string) => {
		const key = "$forecast" + name;
		const node = holes.get(key);
		ok(node, key);
		const value = emit(node);
		terms.set(key, value);
		return value;
	});
	strictEqual(terms.size, 14);
	for (const key of terms.keys()) holes.delete(key);
	const solve = (input: string) =>
		execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:15"], {
			input,
			encoding: "utf8",
		})
			.trim()
			.split("\n");
	const results = solve(proof);
	strictEqual(
		results.join(" "),
		"unsat unsat unsat sat sat sat unsat sat sat sat unsat sat unsat sat sat unsat sat sat unsat sat",
	);
	for (const [from, to, index] of [
		["(+ n (- d 1))", "(+ n d)", 0],
		["(* workload remaining)", "(* workload elapsed)", 0],
		["(ite whole (* count divisor) raw)", "raw", 0],
		["(ite (> extra 0) extra 0)", "extra", 1],
		["(div (* left elapsed) rate)", "(div left rate)", 6],
		["(ite level 0 workload)", "workload", 6],
		["(* excess price)", "excess", 10],
		["(* fee elapsed)", "fee", 10],
		["(* elapsed radix)", "elapsed", 0],
		["(+ priceScale places)", "priceScale", 18],
		["(* horizon multiplier)", "horizon", 15],
		["(distinct window elapsed)", "false", 12],
	] as const) {
		ok(proof.includes(from), from);
		const prefix =
			proof
				.split("(check-sat)")
				.slice(0, index + 1)
				.join("(check-sat)") + "(check-sat)";
		strictEqual(solve(prefix.replace(from, to))[index], "sat", from);
	}
	console.log(
		"Usage, exhaustion and exact forecast charges preserve final rounding across arbitrary meter lines",
	);
}
