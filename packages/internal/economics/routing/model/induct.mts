import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { semantics } from "./instructions.mts";
import { bind, parse, read } from "./syntax.mts";
import { verifyTape } from "./tape.mts";

const compiledProgramSource = read("../dist/program.js");

let verified = false;
export function verifyRegisters() {
	if (verified) return;
	verifyTape();
	const code = parse(compiledProgramSource);
	const ops = Object.keys(semantics);
	const builders = ops
		.map((name) => `${name}(a,b){return this.put({op:$${name},a,b});}`)
		.join("\n");
	const grammar =
		parse(`import { equal, peak, plus, times, within } from "./kernel.js";
import { Tape } from "./tape.js";
const kernel={plus,times,peak,within,equal};
export class Program {
 code=new Tape();widths=new Tape();
 put(i){return this.code.push(i);}
 literal(x){return this.put({op:"literal",value:BigInt(x)});}
 input(width){return this.put({op:"input",width,slot:this.widths.push(width)});}
 ${builders}
 sum(xs){return xs.reduce((a,b)=>this.$sum(a,b),this.literal($zero));}
 all(xs){return xs.reduce((a,b)=>this.$all(a,b),this.literal($one));}
 not(x){return this.$not(x,this.literal($false));}
}
export function interpret(code,algebra){
const registers=new Tape();
function read(index){
const value=registers.get(index);
if(value===undefined)throw new RangeError($readError);
return value;
}
for(const i of code){
if(i.op==="literal")registers.push(algebra.literal(i.value));
else if(i.op==="input")registers.push(algebra.input(i.slot,i.width));
else registers.push(algebra[i.op](read(i.$left),read(i.$right)));
}
return read;
}
export function evaluate(code,choices){
return interpret(code,{
...kernel,
literal:(value)=>value,
input(slot,width){
const x=choices.find((entry)=>entry.slot===String(slot))?.digit??$fallback;
if(!Number.isInteger(x)||x<0||x>=width)throw new RangeError($choiceError);
return BigInt(x);
},
});
}`);
	const holes = new Map<string, ts.Node>();
	bind(grammar, code, holes);
	function prop(id: string) {
		const value = holes.get(`$${id}`);
		ok(value && ts.isIdentifier(value));
		return value.text;
	}
	function num(id: string) {
		const value = holes.get(`$${id}`);
		ok(value && ts.isNumericLiteral(value) && /^[01]$/.test(value.text));
		return value.text;
	}
	for (const id of ["readError", "choiceError"]) {
		const value = holes.get(`$${id}`);
		ok(value && ts.isStringLiteral(value));
	}
	const functions = new Map(Object.entries(semantics));
	function apply(name: string, a: string, b: string) {
		const expr = functions.get(name);
		ok(expr);
		return `(let ((a ${a})(b ${b})) ${expr})`;
	}
	const operand = (name: string) => {
		const which = prop(name);
		ok(which === "a" || which === "b");
		return `(select actual ${which === "a" ? "left" : "right"})`;
	};
	strictEqual(prop("left"), "a");
	strictEqual(prop("right"), "b");
	const lines = [read("Induction.smt2")];
	const answers: string[] = [];
	function step(condition: string, expr: string, spec: string) {
		lines.push(`(push)(assert ${condition})(check-sat)
(push)(assert (not (extendsAt ${expr} ${spec})))(check-sat)(pop)
(assert (not (extendsAt (+ 1 ${expr}) ${spec})))(check-sat)(pop)`);
		answers.push("sat", "unsat", "sat");
	}
	for (const leaf of ["constant", "inputDigit"]) {
		step("(= n 0)", leaf, leaf);
		step("(> n 0)", leaf, leaf);
	}
	for (const name of ops) {
		const op = holes.get(`$${name}`);
		ok(op && ts.isStringLiteral(op));
		step(
			"binary",
			apply(op.text, operand("left"), operand("right")),
			apply(name, "(select expected left)", "(select expected right)"),
		);
	}
	step("true", num("zero"), "0");
	step("true", num("one"), "1");
	step(
		"binary",
		apply(prop("sum"), operand("left"), operand("right")),
		"(+ (select expected left) (select expected right))",
	);
	step(
		"binary",
		apply(prop("all"), operand("left"), operand("right")),
		"(* (select expected left) (select expected right))",
	);
	step(
		"binary",
		apply(prop("not"), "(select actual left)", num("false")),
		"(ite (= (select expected left) 0) 1 0)",
	);
	function predicate(guard: string, expression: string) {
		lines.push(`(push)(assert ${guard})(check-sat)
(push)(assert (not (bit ${expression})))(check-sat)(pop)
(assert (not (bit (+ 2 ${expression}))))(check-sat)(pop)`);
		answers.push("sat", "unsat", "sat");
	}
	predicate("(= width 2)", "inputDigit");
	predicate("(bit constant)", "constant");
	predicate("true", num("one"));
	for (const name of ["within", "equal", "times"]) {
		const op = holes.get(`$${name}`);
		ok(op && ts.isStringLiteral(op));
		const a = operand("left"),
			b = operand("right");
		predicate(
			name === "times" ? `(and (bit ${a}) (bit ${b}))` : "true",
			apply(op.text, a, b),
		);
	}
	predicate("true", apply(prop("not"), operand("left"), num("false")));
	predicate(
		"(and (bit constant) (bit inputDigit))",
		apply(prop("all"), "constant", "inputDigit"),
	);
	const output = execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:60"], {
		input: lines.join("\n"),
		encoding: "utf8",
	});
	deepStrictEqual(output.trim().split(/\s+/), answers);
	const sparse = read("SparseDigits.smt2").replace("@stored", "(> digit 0)");
	function checkSparse(input: string) {
		return execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:30"], {
			input,
			encoding: "utf8",
		}).trim();
	}
	const findProof =
		sparse.slice(0, sparse.indexOf("(check-sat)")).replace("QF_AUFNIA", "ALL") +
		read("SparseLookup.smt2").replace("@fallback", num("fallback"));
	deepStrictEqual(checkSparse(findProof), "unsat\nsat\nsat\nsat\nsat\nsat");
	for (const [from, to] of [
		["(= (bigint (decimal query)) query)", "true"],
		["(and stored matches)", "matches"],
		["(or hit appended)", "appended"],
		["(ite hit priorDigit digit)", "digit"],
		["(ite present value 0)", "(ite present value 1)"],
		["(=> (= query slot) (= queryWidth width))", "true"],
		["(=> present (< query end))", "true"],
		["(store digits slot digit)", "(store digits (+ slot 1) digit)"],
	] as const)
		deepStrictEqual(
			checkSparse(findProof.replace(from, to)).split("\n")[0],
			"sat",
			from,
		);
	console.log(
		"Sparse choice lookup recovers every interpreter input by decimal slot identity",
	);
	ok(
		/^\s*paths:\s+\[#Path, \.\.\.#Path\]$/m.test(
			read("../data-models/routing.cue"),
		),
	);
	const widths = read("InputWidths.smt2");
	deepStrictEqual(checkSparse(widths), "unsat\nsat\nsat\nsat\nsat");
	for (const [from, to] of [
		["(store widths count width)", "(store widths n width)"],
		["(store owners count n)", "(store owners count count)"],
		["(ite input count (- 1))", "(ite input n (- 1))"],
		["(store operands n width)", "(store operands n (+ width 1))"],
		["(ite input (+ count 1) count)", "(+ count 1)"],
		["(=> input (allowed width))", "true"],
		["(covers slot reg n count widths owners code operands)", "true"],
	] as const)
		deepStrictEqual(
			checkSparse(widths.replace(from, to)).split("\n")[0],
			"sat",
			from,
		);
	console.log(
		"Every search width has exactly one matching compiled input register and conversely",
	);
	verified = true;
}
