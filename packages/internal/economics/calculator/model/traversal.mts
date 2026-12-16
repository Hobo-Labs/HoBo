import { ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import type ts from "typescript";
import { bind, parse } from "./bind.mts";

const holes = new Map<string, ts.Node>();
bind(
	parse(`export function searchConfigurations(limit,evaluate){
return minimize(limit,evaluate,(a,b)=>$less);
}
export function minimize(limit,evaluate,less){
if(!Number.isSafeInteger(limit)||limit<1)throw new RangeError("invalid configuration limit");
const path=[];let best;
for(let visit=0;$continue;visit++){
let depth=0;let advance=-1;
const candidate=evaluate((count)=>{
const index=path[depth]??0;
if(!Number.isSafeInteger(count)||index>=count)throw new RangeError("invalid configuration branch");
path[depth]=index;
if($open)advance=depth;
depth++;
return index;
});
if(depth!==path.length)throw new Error("configuration prefix changed during replay");
if($replace)best=candidate;
if($done)return best?{...best,status:"optimal"}:{status:"infeasible"};
path.length=$length;
path[advance]=$successor;
}
return {status:"incomplete"};
}`),
	parse(
		readFileSync(
			new URL("../dist/configuration-search.js", import.meta.url),
			"utf8",
		),
	),
	holes,
);
const values = new Map([
	["visit < limit", "(< visits limit)"],
	[
		"candidate && (!best || less(candidate, best))",
		"(and feasible (or (not seen) (less a b)))",
	],
	["a.cost < b.cost", "(< cost best)"],
	["a.cost <= b.cost", "(<= cost best)"],
	["index + 1 < count", "(< (+ index 1) width)"],
	["index + 1 <= count", "(<= (+ index 1) width)"],
	["advance < 0", "(< latest 0)"],
	["advance <= 0", "(<= latest 0)"],
	["advance + 1", "(+ depth 1)"],
	["advance", "depth"],
	["(path[advance] ?? 0) + 1", "(+ index 1)"],
	["(path[advance] ?? 0) + 2", "(+ index 2)"],
]);
export function traversal(name: string) {
	const expr = holes.get(`$${name}`);
	ok(expr);
	const term = values.get(expr.getText());
	ok(term, expr.getText());
	return term;
}
