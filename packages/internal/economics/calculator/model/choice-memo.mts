import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { bind, parse } from "./bind.mts";

const read = (path: string) =>
	readFileSync(new URL(path, import.meta.url), "utf8");
const runtime = parse(
	ts.transpileModule(read("terms.mts"), {
		compilerOptions: {
			target: ts.ScriptTarget.ESNext,
			module: ts.ModuleKind.ESNext,
		},
	}).outputText,
);
const factory = runtime.statements.find(
	(n) => ts.isFunctionDeclaration(n) && n.name?.text === "problem",
);
ok(factory && ts.isFunctionDeclaration(factory) && factory.body);
const expected = parse(`const names = new Map();
let serial = 0n;
function fresh(sort) {
 const id = \`v\${serial++}\`;
 lines.push(\`(declare-const \${id} \${sort})\`);
 return id;
}
function requireTerm(formula) {
 lines.push(\`(assert \${formula})\`);
}
function choice(key,low,high) {
 const prior = names.get(key);
 if (prior) {
 strictEqual($first, $minimum, "changed decision minimum");
 strictEqual($second, $maximum, "changed decision maximum");
 return prior.id;
 }
 const id=fresh("Int");
 names.set(key,{id,low,high});
 requireTerm(\`(and (<= \${low < 0 ? \`(- \${-low})\` : low} \${id}) (<= \${id} \${high}))\`);
 return id;
}`);
const holes = new Map<string, ts.Node>();
const names = new Set(["names", "serial", "fresh", "requireTerm", "choice"]);
function memoStatements(n: ts.Statement) {
	if (ts.isVariableStatement(n))
		return n.declarationList.declarations.some((d) =>
			names.has(d.name.getText()),
		);
	return ts.isFunctionDeclaration(n) && !!n.name && names.has(n.name.text);
}
const actual = factory.body.statements.filter(memoStatements);
strictEqual(actual.length, expected.statements.length);
for (const [index, pattern] of expected.statements.entries()) {
	const node = actual[index];
	ok(node);
	bind(pattern, node, holes);
}
const uses = new Map([
	["answers", 0],
	["labels", 0],
	["names", 0],
	["serial", 0],
]);
function countReads(node: ts.Node) {
	if (ts.isIdentifier(node) && uses.has(node.text))
		uses.set(node.text, (uses.get(node.text) ?? 0) + 1);
	ts.forEachChild(node, countReads);
}
countReads(factory);
strictEqual(uses.get("answers"), 7);
strictEqual(uses.get("labels"), 3);
strictEqual(uses.get("names"), 3);
strictEqual(uses.get("serial"), 2);
const atoms = new Map(
	Object.entries({
		low: "low",
		high: "high",
		"prior.low": "(select lower key)",
		"prior.high": "(select upper key)",
	}),
);
function field(id: string) {
	const node = holes.get(id);
	ok(node);
	const value = atoms.get(node.getText());
	ok(value);
	return value;
}
const guard = `(and (= ${field("$first")} ${field("$minimum")}) (= ${field("$second")} ${field("$maximum")}))`;
const memo = read("ChoiceMemo.smt2").replace("@compatible", guard);
const check = (input: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:15"], {
		input,
		encoding: "utf8",
	}).trim();
strictEqual(
	check(memo),
	"unsat" + "\nsat".repeat(5) + "\nunsat" + "\nsat".repeat(3),
);
for (const [from, to] of [
	["(+ next intermediates)", "intermediates"],
	["(+ next offset)", "(+ next offset 1)"],
	["(+ next offset)", "(+ serial offset)"],
	["(+ next intermediates)", "next"],
] as const) {
	ok(memo.includes(from));
	strictEqual(check(memo.replace(from, to)).split("\n")[6], "sat", from);
}
console.log(
	"Temporary declarations preserve all prior choice names across arbitrary solver prefixes",
);
for (const [from, to] of [
	["(= (select lower key) low)", "true"],
	["(= (select upper key) high)", "true"],
	["(ite present prior serial)", "serial"],
	["(store keys key id)", "(store keys probe id)"],
	["(store lower key low)", "(store lower key high)"],
	["(store upper key high)", "(store upper key low)"],
	["(ite issue (+ serial 1) serial)", "serial"],
	["(>= prior 0)", "(> prior 0)"],
] as const) {
	ok(memo.includes(from));
	strictEqual(check(memo.replace(from, to)).split("\n")[0], "sat", from);
}
export function verifyChoiceDomain() {
	const compatible = guard
		.replaceAll("(select lower key)", "(lo group quantity)")
		.replaceAll("(select upper key)", "(hi group rule quantity)")
		.replaceAll(/\blow\b/g, "(lo otherGroup otherQuantity)")
		.replaceAll(/\bhigh\b/g, "(hi otherGroup otherRule otherQuantity)");
	const repeatLimit = read("../data-models/calculator.cue").match(
		/^\s*repeat\?:\s*uint32 & >0 & <=([0-9]+)$/m,
	)?.[1];
	ok(repeatLimit);
	const domain = read("ChoiceDomain.smt2")
		.replace("@compatible", compatible)
		.replaceAll("@repeatLimit", repeatLimit);
	strictEqual(check(domain), "unsat\nsat\nsat\nsat");
	for (const [from, to] of [
		["(= group otherGroup)", "true"],
		["(= quantity otherQuantity)", "true"],
		["(=> quantity (= rule otherRule))", "true"],
		["(- (size g) 1)", "(size g)"],
		["(ite q 1", "(ite q 0"],
		["(<= 1 (size group)", "(<= 0 (size group)"],
		[
			"(lo otherGroup otherQuantity)",
			"(hi otherGroup otherRule otherQuantity)",
		],
	] as const) {
		ok(domain.includes(from), from);
		strictEqual(check(domain.replace(from, to)).split("\n")[0], "sat", from);
	}
	console.log(
		"Shared decision and quantity keys preserve certificate bounds in every scenario of one plan",
	);
}

const answerPattern = parse(
	[
		"const answers=[];const labels=[];",
		"function check(label,predicate,answer){",
		"lines.push(`(push)(assert ${predicate})(check-sat)(pop)`);",
		"labels.push(label);answers.push(answer);",
		"}",
		"function prove(){",
		"if(answers.length===0)return 0;",
		'const output=execFileSync(process.env.HOBO_Z3??"z3",["-in","-T:120"],{',
		'input:lines.join("\\n"),encoding:"utf8",maxBuffer:Math.max($floor,$stride*answers.length),',
		"}).trim().split(/\\s+/);",
		"for(const [i,expected] of answers.entries())strictEqual(output[i],expected,labels[i]);",
		"strictEqual(output.length,answers.length);return answers.length;",
		"}",
	].join("\n"),
);
const measures = new Map<string, ts.Node>();
const answerStatements = factory.body.statements.filter((n) =>
	ts.isVariableStatement(n)
		? n.declarationList.declarations.some((d) =>
				["answers", "labels"].includes(d.name.getText()),
			)
		: ts.isFunctionDeclaration(n) &&
			n.name !== undefined &&
			["check", "prove"].includes(n.name.text),
);
strictEqual(answerStatements.length, answerPattern.statements.length);
for (const [index, pattern] of answerPattern.statements.entries()) {
	const actual = answerStatements[index];
	ok(actual);
	bind(pattern, actual, measures);
}
const answersProof = read("SolverAnswers.smt2");
const stride = measures.get("$stride");
const floor = measures.get("$floor");
ok(stride && ts.isNumericLiteral(stride));
ok(floor && ts.isNumericLiteral(floor));
strictEqual(floor.getText(), "1048576");
const framing = read("SolverOutput.smt2")
	.replace("@stride", stride.getText())
	.replaceAll("@floor", floor.getText());
strictEqual(check(framing), "unsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	["stride () Int 7", "stride () Int 6"],
	["(str.substr block 0 cut)", "(str.substr block 1 cut)"],
	["(store slots count parsed)", "(store slots 0 parsed)"],
	["(str.++ line ending)", "(str.++ ending line)"],
	["(<= 0 bytes (* 7 count))", "(<= 0 bytes (* 8 count))"],
	["(= (select words probe) (select slots probe))", "true"],
] as const) {
	ok(framing.includes(from), from);
	strictEqual(check(framing.replace(from, to)).split("\n")[0], "sat", from);
}
for (const left of ["sat", "unsat", "unknown"])
	for (const right of ["sat", "unsat", "unknown"])
		for (const sep of ["\n", "\r\n"])
			strictEqual(
				[left, sep, right, sep].join("").trim().split(/\s+/).join("|"),
				[left, right].join("|"),
			);
console.log(
	"Solver answer lines retain order and every decisive batch fits the configured byte allowance",
);
strictEqual(check(answersProof), "unsat" + "\nsat".repeat(6));
for (const [from, to] of [
	["(and running (= token expected))", "(= token expected)"],
	["(= token expected)", "(or (> token 2) (= token expected))"],
	["(select requested cursor)", "(select requested 0)"],
	["(select received cursor)", "(select received 0)"],
	["(and next (= length size))", "next"],
	["(< cursor length)", "(<= cursor length)"],
] as const)
	strictEqual(
		check(answersProof.replace(from, to)).split("\n")[0],
		"sat",
		from,
	);
console.log(
	"Solver batches require exact ordered answers and reject unknown, missing and extra tokens",
);

const registration = parse(
	[
		"const lines=[arithmetic];let usesPrecision=false;const bounds=decimalBounds();",
		'function bounded(value,guard="true"){',
		"const id=term(value);if(bounds.certified(id))return id;",
		"if(!usesPrecision){lines.push(precisionPredicate);usesPrecision=true;}",
		"requireTerm(implies(guard,`(commercialPrecision ${id})`));return id;}",
		'function term(formula,sort="Real"){',
		'const id=fresh(sort);if(sort==="Real")bounds.record(id,formula);',
		"lines.push(`(assert (= ${id} ${formula}))`);return id;}",
		"return {term,requireTerm,choice,check,prove,fresh,bounded,extendHistory:historyIndex(),};",
	].join("\n"),
);
const layout = [
	...registration.statements.slice(0, 4),
	expected.statements[0],
	...answerPattern.statements.slice(0, 2),
	...expected.statements.slice(1, 3),
	registration.statements[4],
	...expected.statements.slice(3),
	...answerPattern.statements.slice(2),
	registration.statements[5],
];
strictEqual(layout.length, factory.body.statements.length);
for (const [index, pattern] of layout.entries()) {
	const node = factory.body.statements[index];
	ok(pattern && node);
	bind(pattern, node, new Map());
}
const implication = runtime.statements.find(
	(n) => ts.isFunctionDeclaration(n) && n.name?.text === "implies",
);
const implicationPattern = parse(
	"export function implies(condition,result){return `(=> ${condition} ${result})`;}",
).statements[0];
ok(implication && implicationPattern);
bind(implicationPattern, implication, new Map());
const boundedProof = read("BoundedTerms.smt2");
strictEqual(check(boundedProof), "unsat" + "\nsat".repeat(4));
for (const [from, to] of [
	["(=> certified precise)", "true"],
	["(not certified)", "certified"],
	["(and emit (not initialized))", "emit"],
	["(and emit (not initialized))", "false"],
	["(or initialized declareNow)", "declareNow"],
	["(=> guard precise)", "precise"],
	["(=> guard precise)", "true"],
	["(and accepted (or", "(and true (or"],
] as const)
	strictEqual(
		check(boundedProof.replace(from, to)).split("\n")[0],
		"sat",
		from,
	);
console.log(
	"Certified omissions and guarded precision assertions agree for every solver prefix",
);
{
	const statements = factory.body.statements;
	function commands(name: string, argument: string) {
		const fn = statements.find(
			(n) => ts.isFunctionDeclaration(n) && n.name?.text === name,
		);
		ok(fn && ts.isFunctionDeclaration(fn) && fn.body);
		const stmt = fn.body.statements[0];
		ok(
			stmt &&
				ts.isExpressionStatement(stmt) &&
				ts.isCallExpression(stmt.expression),
		);
		const call = stmt.expression;
		strictEqual(call.expression.getText(), "lines.push");
		const [template] = call.arguments;
		ok(
			template &&
				ts.isTemplateExpression(template) &&
				template.templateSpans.length === 1,
		);
		const [span] = template.templateSpans;
		ok(span);
		strictEqual(span.expression.getText(), argument);
		const line = template.head.text + "input" + span.literal.text;
		const tokens = line.match(/\([^()]+\)/g);
		ok(tokens);
		strictEqual(tokens.join(""), line);
		return tokens;
	}
	const scoped = commands("check", "predicate");
	const persistent = commands("requireTerm", "formula");
	function translate(steps: readonly string[], following: readonly string[]) {
		let state = "active",
			output = "answers",
			count = "emitted";
		const stack: string[] = [];
		function step(command: string, input: string) {
			switch (command) {
				case "(push)":
					stack.push(state);
					break;
				case "(pop)": {
					const restore = stack.pop();
					ok(restore);
					state = restore;
					break;
				}
				case "(assert input)":
					state = "(and " + state + " " + input + ")";
					break;
				case "(check-sat)":
					output = "(store " + output + " " + count + " " + state + ")";
					count = "(+ " + count + " 1)";
					break;
				default:
					throw new Error("unsupported solver instruction");
			}
		}
		for (const command of steps) step(command, "predicate");
		const restored = state;
		for (const command of following) step(command, "later");
		return read("SolverScope.smt2")
			.replace("@depth", String(stack.length))
			.replace("@restored", restored)
			.replace("@count", count)
			.replace("@answers", output)
			.replace("@extended", state);
	}
	const scope = translate(scoped, persistent);
	strictEqual(check(scope), "unsat\nsat\nsat\nsat");
	for (const [steps, next] of [
		[scoped.slice(0, -1), persistent],
		[scoped.filter((x) => x !== "(assert input)"), persistent],
		[scoped.filter((x) => x !== "(check-sat)"), persistent],
		[["(push)", "(check-sat)", "(assert input)", "(pop)"], persistent],
		[["(assert input)", "(push)", "(check-sat)", "(pop)"], persistent],
		[[...scoped, "(check-sat)"], persistent],
		[scoped, []],
	] as const)
		strictEqual(check(translate(steps, next)).split("\n")[0], "sat");
	strictEqual(
		check(scope.replace("(store answers emitted", "(store answers 0")).split(
			"\n",
		)[0],
		"sat",
	);
	console.log(
		"Temporary solver predicates preserve every prior query and restore the permanent context",
	);
}
