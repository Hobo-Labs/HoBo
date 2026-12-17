import { ok, strictEqual, throws } from "node:assert/strict";
import ts from "typescript";
import { bind, parse, read } from "./syntax.mts";

function verifyBatch(text: string) {
	const source = parse(
		ts.transpileModule(text, {
			compilerOptions: {
				target: ts.ScriptTarget.ESNext,
				module: ts.ModuleKind.ESNext,
			},
		}).outputText,
	);
	const report = source.statements.find(
		(n) => ts.isFunctionDeclaration(n) && n.name?.text === "certifyReport",
	);
	ok(report && ts.isFunctionDeclaration(report) && report.body);
	const body = report.body.statements;
	const compare = (nodes: readonly ts.Statement[], terms: string[]) =>
		bind(
			parse(terms.join("\n")),
			parse(nodes.map((n) => n.getText()).join("\n")),
			new Map(),
		);
	compare(body.slice(0, 12), [
		"const model=compile(n);",
		"const stale=n.resources.filter((r)=>r.observedAt>n.now||r.observedAt+n.maxAge<n.now).map((r)=>r.id);",
		"deepStrictEqual(model.stale,stale);",
		'if(stale.length){deepStrictEqual(report,{status:"unknown",stale});return 0;}',
		'const lines=["(set-logic QF_NIA)","(define-fun max2 ((x Int)(y Int)) Int (ite (< x y) y x))",];',
		"const answers=[];",
		"function check(predicate,answer){lines.push(`(push)(assert ${predicate})(check-sat)(pop)`);answers.push(answer);}",
		"let serial=0;",
		"function define(expr){const id=`t${serial++}`;lines.push(`(define-fun ${id} () Int ${expr})`);return id;}",
		'let slot=0n;let count=1n,rank="0";',
		"function variable(width){strictEqual(model.p.widths.get(slot),width);const id=`x${slot++}`;",
		"lines.push(`(declare-const ${id} Int)(assert (and (>= ${id} 0) (< ${id} ${width})))`);",
		"count=count>BigInt(n.limit)?count:count*BigInt(width);",
		"rank=define(`(+ (* ${rank} ${width}) ${id})`);return id;}",
	]);
	const boundary = body.length - 10;
	ok(boundary > 12);
	compare(body.slice(boundary, boundary + 4), [
		'check("true","sat");',
		"check(or([",
		"`(distinct ${and(guard)} (= ${reg(model.valid)} 1))`,...allocations,",
		"...axes.map((a)=>`(distinct ${reg(model.scores[a])} ${scores[a]})`),",
		"...model.costs.map((v,i)=>`(distinct ${reg(v)} ${totals[i]})`),",
		"...model.scenarios.map((s,i)=>`(distinct ${reg(s.delay)} ${events[i]?.delay})`),",
		"...Array.from(model.reserve,([id,v])=>`(distinct (= ${reg(v)} 1) ${or(active.get(id)??[])})`),",
		']),"unsat");',
		"const complete=count<=BigInt(n.limit);",
		"lines.push(`(assert (< ${rank} ${n.limit}))`);",
	]);
	compare(body.slice(-5, -4), ["lines.push(`(assert ${and(guard)})`);"]);
	compare(body.slice(-3), [
		'const output=execFileSync(process.env.HOBO_Z3??"z3",["-in","-T:90"],{',
		'input:lines.join("\\n"),maxBuffer:Math.max(1048576,7*answers.length),encoding:"utf8",});',
		"deepStrictEqual(output.trim().split(/\\s+/),answers);return answers.length;",
	]);
	const failure = body.at(-6);
	const policy = body.at(-4);
	ok(failure && ts.isIfStatement(failure) && !failure.elseStatement);
	ok(policy && ts.isIfStatement(policy) && policy.elseStatement);
	for (const n of [failure, policy])
		strictEqual(n.expression.getText(), "!report.plan");
	function inspect(n: ts.Node) {
		if (ts.isIdentifier(n)) {
			ok(!["answers", "serial"].includes(n.text), n.getText());
			if (n.text === "count") strictEqual(n.parent.getText(), "Number(count)");
			if (n.text === "rank")
				ok(
					ts.isTemplateSpan(n.parent) ||
						ts.isBindingElement(n.parent) ||
						(ts.isBinaryExpression(n.parent) &&
							["below < rank", "rank <= atOrBelow"].includes(
								n.parent.getText(),
							)),
					n.parent.getText(),
				);
			if (n.text === "lines") {
				const statement = n.parent.parent;
				ok(ts.isCallExpression(statement));
				strictEqual(
					statement.getText(),
					'lines.push("(declare-const position Int)")',
				);
			}
		}
		ts.forEachChild(n, inspect);
	}
	function noReturn(n: ts.Node) {
		if (ts.isFunctionLike(n)) return;
		ok(!ts.isReturnStatement(n));
		ts.forEachChild(n, noReturn);
	}
	for (const n of [...body.slice(12, boundary), failure, policy]) {
		inspect(n);
		noReturn(n);
	}
}
export function verifyCertificateScope(run: (proof: string) => string) {
	const source = read("certify.mts");
	verifyBatch(source);
	for (const [from, to] of [
		['check("true", "sat");', ""],
		["answers.push(answer);", ""],
		["count <= BigInt(n.limit)", "count < BigInt(n.limit)"],
		["(< ${rank} ${n.limit})", "(<= ${rank} ${n.limit})"],
		["deepStrictEqual(output.trim()", "deepStrictEqual(output.trimStart()"],
		["const guard: string[] = [];", "return 0; const guard: string[] = [];"],
		[
			'lines.push("(declare-const position Int)");',
			'lines.push("(assert false)");',
		],
	] as const) {
		ok(source.includes(from), from);
		throws(() => verifyBatch(source.replace(from, to)), {
			name: "AssertionError",
		});
	}
	const proof = read("CertificateScope.smt2");
	strictEqual(run(proof), "unsat" + "\nsat".repeat(4));
	for (const [from, to] of [
		["(* count width)", "count"],
		["(* rank width)", "rank"],
		["(< ordinal limit)", "(<= ordinal limit)"],
		["(<= after limit)", "(< after limit)"],
		["Bool mismatch)", "Bool (and mismatch valid))"],
		["(and visited valid)", "valid"],
	] as const) {
		ok(proof.includes(from), from);
		strictEqual(run(proof.replace(from, to)).split("\n")[0], "sat", from);
	}
	strictEqual(
		run(read("../../calculator/model/SolverAnswers.smt2")),
		"unsat" + "\nsat".repeat(6),
	);
	console.log(
		"Routing certificates compare the whole model before restricting solver queries to visited and feasible ranks",
	);
}
