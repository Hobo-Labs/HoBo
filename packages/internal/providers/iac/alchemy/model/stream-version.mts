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
const compact = (n: ts.Node) =>
	n.getText().replaceAll(/\s/g, "").replaceAll(",)", ")");
for (const [dir, extension] of [
	["lib", "js"],
	["src", "ts"],
] as const) {
	const load = (name: string) => {
		const path = `${dir}/${name}.${extension}`;
		return ts.createSourceFile(
			path,
			read("../node_modules/@alchemy.run/domain/" + path),
			ts.ScriptTarget.ESNext,
			true,
		);
	};
	const batch = variable(load("Kernel"), "applyBatch");
	strictEqual(
		compact(variable(batch, "current")),
		"codec&&snapshot.state!==null?codec.decode(snapshot.state):null",
	);
	strictEqual(
		compact(variable(batch, "checkpoints")),
		"{...snapshot.checkpoints}",
	);
	strictEqual(compact(variable(batch, "lastFact")), "snapshot.last");
	const loop = one(
		batch,
		ts.isForOfStatement,
		(n) => n.expression.getText() === "batch",
	);
	strictEqual(loop.initializer.getText(), "const delivery");
	ok(ts.isBlock(loop.statement));
	const [sent, old, future, duplicate] = loop.statement.statements;
	ok(
		sent &&
			old &&
			future &&
			duplicate &&
			ts.isIfStatement(old) &&
			ts.isIfStatement(future) &&
			ts.isIfStatement(duplicate),
	);
	strictEqual(compact(sent), "constsent=delivery.target.generation??0;");
	ok(
		ts.isContinueStatement(old.thenStatement) &&
			ts.isContinueStatement(duplicate.thenStatement),
	);
	ok(!old.elseStatement && !future.elseStatement && !duplicate.elseStatement);
	ok(compact(future.thenStatement).startsWith("{returnyield*Effect.die("));
	const assignment = (key: string) =>
		one(
			loop,
			ts.isBinaryExpression,
			(n) =>
				n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
				compact(n.left) === key,
		);
	const save = assignment("checkpoints[delivery.source]");
	const last = assignment("lastFact");
	const update = assignment("current");
	strictEqual(save.parent.parent, loop.statement);
	strictEqual(last.parent.parent, loop.statement);
	ok(duplicate.end < save.pos && save.end < last.pos && last.end < update.pos);
	strictEqual(field(last.right, "stream").getText(), "delivery.source");
	strictEqual(
		compact(variable(loop, "before")),
		"stateful?(current??def.initial):null",
	);
	strictEqual(
		compact(variable(loop, "evolveFn")),
		"stateful?pick(evolve,delivery.tag,delivery.origin,route):undefined",
	);
	strictEqual(compact(update.right), "evolveFn(before,event,context)??null");
	const next = variable(batch, "next");
	strictEqual(compact(field(next, "state")), "encodeState(current)");
	ok(
		compact(next).includes(
			",checkpoints,seq,...(generation>0?{generation}:{}),...(lastFact===undefined?{}:{last:lastFact}),",
		),
	);
	const snapshot = one(load("Model"), ts.isObjectLiteralExpression, (n) =>
		n.properties.some(
			(p) =>
				ts.isPropertyAssignment(p) &&
				p.name.getText() === "position" &&
				p.initializer.getText().includes("snapshot."),
		),
	);
	strictEqual(
		compact(field(snapshot, "state")),
		"Option.getOrNull(decodeSnapshot(kernel,view,snapshot))",
	);
	strictEqual(compact(field(snapshot, "cursor")), "snapshot.seq");
	strictEqual(compact(field(snapshot, "position")), "snapshot.last??null");
	const translate = translator(
		new Map([
			["sent", "deliveryGen"],
			["generation", "consumerGen"],
			["checkpoints[delivery.source] ?? 0", "checkpoint"],
			["delivery.seq", "seq"],
		]),
	);
	const projection = read("ViewPosition.smt2")
		.replace("@old", translate(old.expression))
		.replace("@new", translate(future.expression))
		.replace("@skip", translate(duplicate.expression))
		.replace("@seq", translate(field(last.right, "seq")))
		.replace("@checkpoint", translate(save.right))
		.replace("@observed", "nextPosition");
	strictEqual(run(projection), "unsat\nsat\nsat\nsat\nsat\nsat");
	for (const [from, to] of [
		["(>= checkpoint seq)", "(> checkpoint seq)"],
		["(< deliveryGen consumerGen)", "false"],
		["(> deliveryGen consumerGen)", "false"],
		["(ite applied seq position)", "position"],
		["(ite applied seq checkpoint)", "checkpoint"],
		["(evolve state seq)", "state"],
		["observed () Int nextPosition", "observed () Int nextCursor"],
	] as const)
		strictEqual(run(projection.replace(from, to)).split("\n")[0], "sat", from);
}
console.log(
	"Single-source view snapshots preserve the last applied sequence across retries, stale generations and ordered updates",
);
