import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { read, translator } from "./routing-syntax.mts";

function one<T extends ts.Node>(
	root: ts.Node,
	guard: (n: ts.Node) => n is T,
	accept: (node: T) => boolean,
) {
	const matches: T[] = [];
	function visit(n: ts.Node) {
		if (guard(n) && accept(n)) matches.push(n);
		ts.forEachChild(n, visit);
	}
	visit(root);
	strictEqual(matches.length, 1);
	const match = matches[0];
	ok(match);
	return match;
}
function variable(root: ts.Node, key: string) {
	const value = one(
		root,
		ts.isVariableDeclaration,
		(n) => n.name.getText() === key,
	).initializer;
	ok(value);
	return value;
}
function field(root: ts.Node, key: string) {
	return one(root, ts.isPropertyAssignment, (n) => n.name.getText() === key)
		.initializer;
}
function invoke(root: ts.Node, fn: string) {
	return one(root, ts.isCallExpression, (n) => n.expression.getText() === fn);
}
const run = (input: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:10"], {
		input,
		encoding: "utf8",
	}).trim();
for (const file of ["lib/Kernel.js", "src/Kernel.ts"]) {
	const kernel = ts.createSourceFile(
		file,
		read(`../node_modules/@alchemy.run/domain/${file}`),
		ts.ScriptTarget.ESNext,
		true,
	);
	const scope = variable(kernel, "aggregateKit");
	strictEqual(variable(scope, "commit").getText(), "commitOf(aggregate)");
	const decide = variable(scope, "decideAndCommit");
	const context = invoke(decide, "Aggregate.decisionOf");
	const append = invoke(decide, "commit");
	const eventBatch = append.arguments[3],
		base = append.arguments[2];
	ok(base && eventBatch);
	strictEqual(eventBatch.getText(), "judged.events");
	strictEqual(variable(decide, "decided").getText(), eventBatch.getText());
	const commit = variable(kernel, "commitOf");
	const runCommit = invoke(commit, "Effect.fnUntraced").arguments[0];
	ok(runCommit && ts.isFunctionExpression(runCommit));
	strictEqual(runCommit.parameters[2]?.name.getText(), "version");
	strictEqual(runCommit.parameters[3]?.name.getText(), "decided");
	const loop = one(
		commit,
		ts.isForOfStatement,
		(n) => n.expression.getText() === "decided.entries()",
	);
	strictEqual(loop.initializer.getText(), "const [index, event]");
	const insert = invoke(loop, "events.push");
	strictEqual(insert.arguments[0]?.getText(), "stored");
	const envelope = variable(loop, "envelope");
	const next = one(
		decide,
		ts.isObjectLiteralExpression,
		(s) =>
			ts.isReturnStatement(
				ts.isAsExpression(s.parent) ? s.parent.parent : s.parent,
			) &&
			s.properties.some(
				(p) =>
					ts.isPropertyAssignment(p) &&
					p.name.getText() === "_tag" &&
					p.initializer.getText() === '"Accepted"',
			),
	);
	const emit = translator(
		new Map([
			["version", "base"],
			["input.version", "prior"],
			["decided.length", "count"],
			["index", "i"],
			["1", "1"],
		]),
	);
	const script = read("StreamVersion.smt2")
		.replace("@base", emit(base))
		.replace("@context", emit(field(context, "version")))
		.replace("@seq", emit(field(envelope, "seq")))
		.replace("@next", emit(field(next, "version")));
	strictEqual(run(script), "sat\nunsat\nsat\nsat");
	for (const [from, to] of [
		["base () Int prior", "base () Int 0"],
		["context () Int prior", "context () Int 0"],
		["(+ base i)", "base"],
		["(+ prior count)", "(+ prior 1)"],
	] as const)
		strictEqual(run(script.replace(from, to)).split("\n")[1], "sat", from);
}
console.log(
	"Alchemy command context, event sequence and accepted stream version agree across both package entry points",
);
