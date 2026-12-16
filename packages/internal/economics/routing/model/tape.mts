import { deepStrictEqual, ok } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import type ts from "typescript";
import { bind, parse, read } from "./syntax.mts";

export function verifyTape() {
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
 $grow;
 return index;
 }
 get(index){
 if($outside)return undefined;
 const {page,d}=this.locate(index);
 return page.values[d];
 }
 *[Symbol.iterator](){
 for(let i=0n;$more;$step){
 const value=this.get($read);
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
		["grow", "this.length++", "(+ n 1)"],
		[
			"outside",
			"index < 0n || index >= this.length",
			"(or (< x 0) (>= x len))",
		],
		["more", "i < this.length", "(< pos n)"],
		["step", "i++", "(+ pos 1)"],
		["read", "i", "pos"],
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
	deepStrictEqual(holes.size, 8);
	deepStrictEqual(check(proof), "sat\nunsat\nsat\nunsat\nsat\nsat\nsat");
	for (const [from, to] of [
		["(>= x len)", "(> x len)"],
		["(< x 0)", "false"],
		["lengthAfter () Int (+ n 1)", "lengthAfter () Int n"],
		["more () Bool (< pos n)", "more () Bool (<= pos n)"],
		["(ite more (+ pos 1)", "(ite more (+ pos 2)"],
		["(select stream pos)", "(select stream 0)"],
		["(store output pos", "(store output 0"],
	] as const)
		deepStrictEqual(check(proof.replace(from, to)).split("\n")[3], "sat", from);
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
}
