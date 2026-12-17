import "../../calculator/model/journal-blocks.mts";
import { deepStrictEqual, ok } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import type ts from "typescript";
import { bind, parse, read } from "./syntax.mts";

const holes = new Map<string, ts.Node>();
bind(
	parse(`export class Tape{
 root={children:[],values:[]};
 length=0n;
 locate(index){
 let page=this.root;
 while($branch){
 const d=Number($digit);
 page=page.children[d]??={children:[],values:[]};
 index=$next;
 }
 return {page,d:Number(index)};
 }
 push(value){
 const index=this.length;
 const {page,d}=this.locate(index);
 page.values[d]=value;
 this.length++;
 return index;
 }
 get(index){
 if(index<0n||index>=this.length)return undefined;
 const {page,d}=this.locate(index);
 return page.values[d];
 }
receipt(){
 if(this.length<=$cap)return Array.from(this);
 return {blocks:[this.range(0n,this.length)]};
}
range(start,end){
 if(end-start===1n){
 const value=this.get($source);
 if(value===undefined)throw new RangeError("missing receipt entry");
 return {value};
 }
 const mid=$mid;
 return {left:this.range(start,mid),right:this.range(mid,end)};
}
 *[Symbol.iterator](){
 for(let i=0n;i<this.length;i++){
 const value=this.get(i);
 if(value===undefined)throw new RangeError("missing tape entry");
 yield value;
 }
 }
}`),
	parse(read("../dist/tape.js")),
	holes,
);
let proof = read("Tape.smt2");
for (const [key, expected, formula] of [
	["branch", "index >= 256n", "(>= x 256)"],
	["digit", "index % 256n", "(mod x 256)"],
	["next", "index / 256n", "(div x 256)"],
] as const) {
	const term = holes.get(`$${key}`);
	ok(term);
	deepStrictEqual(term.getText(), expected);
	proof = proof.replace(`@${key}`, formula);
}
const check = (input: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:30"], {
		input,
		encoding: "utf8",
	}).trim();
deepStrictEqual(check(proof), "sat\nunsat\nsat");
for (const [from, to] of [
	["(>= x 256)", "(> x 256)"],
	["(mod x 256)", "(mod x 255)"],
	["(div x 256)", "(div x 257)"],
	["(= (next i) (next j))", "true"],
	["(store slots n value)", "(store slots (+ n 1) value)"],
	["(store children (digit i) child)", "children"],
	["(store slots (digit i) value)", "slots"],
] as const)
	deepStrictEqual(check(proof.replace(from, to)).split("\n")[1], "sat", from);
console.log(
	"Radix paths terminate, distinguish arbitrary bigint registers and preserve earlier slots",
);

const receipt = read("RuleReceipt.smt2");
deepStrictEqual(check(receipt), "sat\nunsat\nsat");
for (const [from, to] of [
	[
		"(+ previousChecks 1 resources (* 3 pathTotal))",
		"(+ previousChecks 2 resources (* 3 pathTotal))",
	],
	["(div (+ start end) 2)", "start"],
	["(+ left (- i mid))", "(- i mid)"],
	["(<= emitted maxList)", "true"],
	["(* 3 4294967295 4294967295)", "(* 5 4294967295 4294967295)"],
] as const)
	deepStrictEqual(check(receipt.replace(from, to)).split("\n")[1], "sat", from);
const maximum = receipt.match(/\(define-fun maxChecks \(\) Int (.+)\)/)?.[1];
const cap = holes.get("$cap")?.getText();
ok(maximum && cap && /^[0-9]+n$/.test(cap));
deepStrictEqual(holes.get("$source")?.getText(), "start");
deepStrictEqual(holes.get("$mid")?.getText(), "(start + end) / 2n");
const ranges = read("ReceiptRange.smt2")
	.replace("@max", maximum)
	.replace("@cap", cap.slice(0, -1))
	.replace("@mid", "(div (+ start end) 2)")
	.replace("@source", "start")
	.replace("@ceiling", String(1n << 98n));
deepStrictEqual(check(ranges), "unsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(<= emitted 4294967295)", "(< emitted 4294967295)"],
	["(div (+ start end) 2)", "start"],
	["(select input start)", "(select input end)"],
	["(segment start mid start before)", "(segment start mid mid before)"],
	["(+ start (- mid start))", "start"],
	["(- probe offset)", "probe"],
	["(segment mid end (+ start (- mid start)) first)", "first"],
	[String(1n << 98n), String(1n << 97n)],
] as const) {
	ok(ranges.includes(from));
	deepStrictEqual(check(ranges.replace(from, to)).split("\n")[0], "sat", from);
}
console.log(
	"Routing receipts preserve every tape position through journal traversal within 98 splits",
);
