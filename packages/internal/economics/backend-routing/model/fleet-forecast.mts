import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { bind, parse } from "@hobo/economics-calculator/model/bind";
import ts from "typescript";

const read = (path: string) =>
	readFileSync(new URL(path, import.meta.url), "utf8");
const holes = new Map<string, ts.Node>();
const lookup = `const own=input.observations.find((entry)=>entry.name===backend);
const elapsed=Math.max(1,input.nowMs-input.period.startsAtMs);
const remaining=Math.max(0,input.period.endsAtMs-input.nowMs);
const unknowns=[];`;
const missing = `if(workload===undefined){unknowns.push(\`\${allowance.unit}:workload-not-measured\`);continue;}`;
const absent = `if(allowance.included===undefined){unknowns.push(\`\${allowance.unit}:allowance-unknown\`);continue;}`;
const charge = `if(allowance.beyond==="metered"){
 charges.push({windowMs:prediction.windowMs,places:prediction.places,excessTime:prediction.excessTime,priceMicros:allowance.meteredMicrosPerUnit??0,});
 continue;
}`;
const invoke = "safeProjection(forecastCostMicros(elapsed,fee,charges))";
const writer = `function project(input,backend,writer){
 const model=input.models.find((entry)=>entry.backend===backend);
 ${lookup}
 let exhaustsInMs="never";let exhaustedUnit;
 const charges=[];const measurements=[];
 if(model===undefined)unknowns.push("no-financial-model");
 for(const allowance of model?.allowances??[]){
 const level=FLEET_LEVEL_UNITS.includes(allowance.unit);
 const workload=measured(writer,allowance.unit);
 ${missing}
 const spent=level?0:(measured(own,allowance.unit)??0);
 const prediction=forecastUsage({elapsedMs:elapsed,remainingMs:remaining,spent,workload,included:allowance.included??0,level,whole:true,});
 const projected=safeProjection(prediction.count);
 if(projected===undefined)unknowns.push(\`\${allowance.unit}:forecast-out-of-range\`);
 else measurements.push({unit:allowance.unit,used:projected});
 ${absent}
 ${charge}
 const runsOutIn=prediction.runsOut;
 if(runsOutIn!==undefined&&(exhaustsInMs==="never"||$earlier)){
 exhaustsInMs=runsOutIn;exhaustedUnit=allowance.unit;
 }
 }
 const fee=model?.fixedMonthlyFeeMicros;
 if(model!==undefined&&fee===undefined)unknowns.push("fee-unknown");
 const costBoundMicros=fee===undefined||unknowns.length>0?undefined:${invoke};
 if(costBoundMicros===undefined&&fee!==undefined&&unknowns.length===0)unknowns.push("cost-out-of-range");
 const verdict=costBoundMicros===undefined?{ok:true,code:"budget-not-evaluated",reason:"a fact is missing"}:input.checkBudget({backend,costBoundMicros,measurements,nowMs:input.nowMs,});
 return {exhaustsInMs:exhaustsInMs==="never"&&unknowns.length>0?"unknown":exhaustsInMs,exhaustedUnit,unknowns,verdict,};
}`;
const budget = `function project(input,backend){
 const offer=input.offers.find((entry)=>entry.model.backend===backend);
 ${lookup}
 if(offer===undefined)return {tier:undefined,fraction:undefined,fractionUnit:undefined,costMicros:undefined,capMicros:0,unknowns:["no-financial-model"],};
 let fraction=0;let fractionUnit;const charges=[];
 for(const allowance of offer.model.allowances){
 const workload=amount(input.workload,allowance.unit);
 ${missing}
 const spent=amount(own?.observation.usage,allowance.unit)??0;
 ${absent}
 const prediction=forecastUsage({elapsedMs:elapsed,remainingMs:remaining,spent,workload,included:allowance.included,level:FLEET_LEVEL_UNITS.includes(allowance.unit),whole:false,});
 ${charge}
 const share=prediction.fraction;
 if($higher){fraction=share;fractionUnit=allowance.unit;}
 }
 const fee=offer.model.fixedMonthlyFeeMicros;
 if(fee===undefined)unknowns.push("fee-unknown");
 return {tier:offer.tier,fraction:unknowns.length>0?undefined:fraction,fractionUnit,costMicros:fee===undefined||unknowns.length>0?undefined:${invoke},capMicros:offer.capMicros??0,unknowns,};
}`;
for (const [file, template] of [
	["policy", writer],
	["routing", budget],
] as const) {
	const tree = parse(read(`../dist/${file}.js`));
	for (const line of [
		file === "policy"
			? 'import {forecastCostMicros,forecastHeadroomMs,forecastUsage,isBillingDay,} from "@hobo/economics-calculator";'
			: 'import {forecastCostMicros,forecastUsage,} from "@hobo/economics-calculator";',
		'import {safeProjection} from "./projection.js";',
	]) {
		const target = parse(line).statements[0];
		ok(target && ts.isImportDeclaration(target));
		const imports = tree.statements.filter(
			(s) =>
				ts.isImportDeclaration(s) &&
				s.moduleSpecifier.getText() === target.moduleSpecifier.getText(),
		);
		const actual = imports[0];
		ok(actual && imports.length === 1);
		bind(parse(target.getText()), parse(actual.getText()), holes);
	}
	const rows = tree.statements.filter(
		(s) => ts.isFunctionDeclaration(s) && s.name?.text === "project",
	);
	const expected = parse(template).statements[0],
		actual = rows[0];
	ok(expected && actual && rows.length === 1);
	bind(parse(expected.getText()), parse(actual.getText()), holes);
}
bind(
	parse(
		"export function safeProjection(value){if($unsafe)return undefined;return Number(value);}",
	),
	parse(read("../dist/projection.js")),
	holes,
);
function op(key: string, left: string, right: string) {
	const node = holes.get(key);
	ok(
		node &&
			ts.isBinaryExpression(node) &&
			node.left.getText() === left &&
			node.right.getText() === right,
	);
	const symbol = node.operatorToken.getText();
	ok(["<", "<=", ">", ">="].includes(symbol));
	return symbol;
}
const unsafe = holes.get("$unsafe");
ok(
	unsafe &&
		ts.isBinaryExpression(unsafe) &&
		unsafe.operatorToken.kind === ts.SyntaxKind.BarBarToken,
);
holes.set("low", unsafe.left);
holes.set("high", unsafe.right);
const proof = read("FleetForecast.smt2")
	.replace("@time", op("$earlier", "runsOutIn", "exhaustsInMs"))
	.replace("@peak", op("$higher", "share", "fraction"))
	.replace(
		"@unsafe",
		`(or (${op("low", "value", "0n")} v 0) (${op("high", "value", "BigInt(Number.MAX_SAFE_INTEGER)")} v ${Number.MAX_SAFE_INTEGER}))`,
	);
const solve = (input: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:10"], {
		input,
		encoding: "utf8",
	}).trim();
strictEqual(
	solve(proof),
	"unsat" + "\nsat".repeat(8) + "\nunsat\nsat\nsat\nsat",
);
for (const [from, to] of [
	["(ite replacePeak seen peakAt)", "peakAt"],
	["(ite replaceTime seen timeAt)", "timeAt"],
	["(ite replacePeak seen peakAt)", "seen"],
	["(ite replaceTime seen timeAt)", "seen"],
	["(>= share peak)", "(> share peak)"],
	["(< time first)", "(<= time first)"],
] as const)
	strictEqual(solve(proof.replace(from, to)).split("\n")[9], "sat", from);
for (const [from, to] of [
	[
		"(and fixed (= included 0) (> raw 0))",
		"(and fixed (= included 0) (>= raw 0))",
	],
	["(or zeroHit", "(or false"],
	["(and fixed (= included 0)", "(and valid (= included 0)"],
	["(>= share peak)", "(> share peak)"],
	["(< time first)", "(<= time first)"],
	["(> v 9007199254740991)", "(>= v 9007199254740991)"],
	["(bit (not present))", "0"],
	["(bit (and present (not allowance)))", "0"],
	["(and valid metered)", "metered"],
	["(and valid (not metered))", "valid"],
	["(bit present)", "0"],
	["(unsafe projected)", "false"],
	["(not overflow)", "true"],
	["(unsafe amount)", "false"],
	["(not fee)", "false"],
] as const) {
	ok(proof.includes(from));
	strictEqual(solve(proof.replace(from, to)).split("\n")[0], "sat", from);
}
console.log(
	"Fleet projection partitions known and missing meters and preserves the peak share, earliest exhaustion and exact output bounds",
);
