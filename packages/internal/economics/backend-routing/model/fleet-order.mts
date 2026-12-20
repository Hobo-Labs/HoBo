import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { bind, parse } from "@hobo/economics-calculator/model/bind";
import ts from "typescript";

const read = (path: string) =>
	readFileSync(new URL(path, import.meta.url), "utf8");
const solve = (input: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:30"], {
		input,
		encoding: "utf8",
	}).trim();
strictEqual(solve(read("FleetSign.smt2")), "unsat");
function order(budget: boolean) {
	const program = parse(
		read(budget ? "../dist/routing.js" : "../dist/policy.js"),
	);
	const name = budget ? "routeFleetByBudget" : "decideFleet";
	const found = program.statements.filter(
		(s) => ts.isFunctionDeclaration(s) && s.name?.text === name,
	);
	const fn = found[0];
	ok(found.length === 1 && fn && ts.isFunctionDeclaration(fn) && fn.body);
	const captures = new Map<string, ts.Node>();
	function check(source: string, body: ts.Block | ts.SourceFile = fnBody) {
		const pattern = parse(source).statements[0];
		ok(pattern && ts.isVariableStatement(pattern));
		const id = pattern.declarationList.declarations[0]?.name.getText();
		ok(id);
		const rows = body.statements.filter(
			(s) =>
				ts.isVariableStatement(s) &&
				s.declarationList.declarations.some((d) => d.name.getText() === id),
		);
		const row = rows[0];
		ok(rows.length === 1 && row, id);
		bind(pattern, row, captures);
	}
	const fnBody = fn.body;
	const path = budget ? "candidate.backend" : "backend";
	const tail = `(left.${path} < right.${path} ? -1 : $tie)`;
	if (budget) {
		check("const TIER_RANK={free:0,prepaid:1,payg:2,};", program);
		check(
			"const better=(left,right)=>left[0]-right[0]||left[1]-right[1]||left[2]-right[2]||0;",
		);
		check(
			`const others=members.filter((backend)=>backend!==assignment.active).map((backend)=>evaluate(backend,false)).sort((left,right)=>Number(right.candidate.eligible)-Number(left.candidate.eligible)||better(left.rank,right.rank)||${tail});`,
		);
		const failures = fnBody.statements.filter(
			(s) => ts.isIfStatement(s) && s.expression.getText() === "failing",
		);
		const failure = failures[0];
		ok(
			failures.length === 1 &&
				failure &&
				ts.isIfStatement(failure) &&
				ts.isBlock(failure.thenStatement),
		);
		check(
			"const target=others.find((entry)=>entry.candidate.eligible)??others.find((entry)=>entry.failoverTarget);",
			failure.thenStatement,
		);
		check("const best=others.find((entry)=>entry.candidate.eligible);");
	} else {
		check(
			"const FEASIBILITY_RANK={feasible:0,unknown:1,infeasible:2};",
			program,
		);
		check(`const candidates=standbys.map($evaluate).sort((left,right)=>Number(right.eligible)-Number(left.eligible)||
 FEASIBILITY_RANK[left.feasibility]-FEASIBILITY_RANK[right.feasibility]||
 (failing?(left.lagMs??Number.MAX_SAFE_INTEGER)-(right.lagMs??Number.MAX_SAFE_INTEGER):compareDuration(left.duration,right.duration)) || left.latency-right.latency||${tail}).map(({latency:_latency,duration,...candidate})=>({...candidate,exhaustsInMs:reportDuration(duration),}));`);
		check("const best=candidates.find((candidate)=>candidate.eligible);");
	}
	const tie = captures.get("$tie");
	ok(tie);
	if (ts.isNumericLiteral(tie)) return tie.text;
	const expected = parse(`left.${path}>right.${path}?1:0;`).statements[0];
	ok(expected && ts.isExpressionStatement(expected));
	bind(expected.expression, tie, new Map());
	return "(ite (> (name a) (name b)) 1 0)";
}
const model = read("FleetOrder.smt2");
const terms = [order(false), order(true)];
for (const term of terms) {
	const input = model.replace("@tail", term);
	strictEqual(
		solve(input),
		"unsat\nsat\nsat\nsat\nunsat\nsat\nsat\nsat\nunsat\nsat\nsat\nsat",
	);
}
for (const [from, to] of [
	["@tail", "1"],
	["(bit (eligible b))", "(bit (eligible a))"],
	["(tier a) (tier b)", "(tier b) (tier a)"],
	["(metric a) (metric b)", "(metric b) (metric a)"],
	["(last a) (last b)", "(last b) (last a)"],
	["(<= (position a) (position b))", "true"],
] as const) {
	ok(model.includes(from));
	strictEqual(
		solve(model.replace(from, to).replace("@tail", terms[0] ?? "")).split(
			"\n",
		)[0],
		"sat",
		from,
	);
}
for (const [from, to] of [
	["(matches backup k) (some k) tail", "(matches backup k) tail (some k)"],
	["(matches backup k) (some k) tail", "(eligible k) (some k) tail"],
	["(matches backup k) (some k) tail", "(allowed k) (some k) tail"],
	["(= first none) second first", "(= second none) first second"],
	["(= first none) second first", "(= first none) none first"],
] as const) {
	ok(model.includes(from));
	strictEqual(
		solve(model.replace(from, to).replace("@tail", terms[1] ?? "")).split(
			"\n",
		)[4],
		"sat",
		from,
	);
}
for (const [from, to] of [
	["(step false x primary)", "(step true x primary)"],
	["(step true x spare)", "(step false x spare)"],
	["(priority nextPrimary nextSpare)", "nextPrimary"],
	["(=> (eligible x) (allowed x))", "true"],
	["(stable x (row spare))", "true"],
] as const) {
	ok(model.includes(from));
	const faulty = model.replace(from, to).replace("@tail", terms[1] ?? "");
	strictEqual(solve(faulty).split("\n")[8], "sat", from);
}
console.log(
	"Both compiled fleet orders are consistent and preserve the earliest eligible minimum and ordered emergency fallback for finite ranking keys",
);
