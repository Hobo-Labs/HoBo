import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { parse, read, translator } from "./routing-syntax.mts";

import { stationWindow } from "./station-arithmetic.mts";

const phases = [
	"Unregistered",
	"Steady",
	"TtlLowering",
	"Ramping",
	"RolledBack",
	"ReconciliationRequired",
];
const names = new Map<string, string>(
	phases.map((phase, i) => [JSON.stringify(phase), String(i)]),
);
names.set("state._tag", "phase");
for (const zero of ["ZERO_WEIGHT", "ZERO_SWAPS", "ZERO_COUNT"])
	names.set(zero, "0");
names.set("null", "(- 1)");
const inputs = [
	"phase",
	"incumbent",
	"challenger",
	"ttlSeconds",
	"swapsInWindow",
	"targetWeightPercent",
	"reason",
	"incoming",
	"restored",
	"to",
	"weight",
	"restoredTtl",
	"ttl",
	"why",
	"count",
	"lastCompletedAtMs",
	"lastRollbackAtMs",
	"proposedAtMs",
	"incomingProposal",
	"completed",
	"rolledBack",
	"resolved",
	"stale",
];
for (const clock of ["lastCompletedAtMs", "lastRollbackAtMs", "proposedAtMs"])
	names.set(`state.${clock}`, clock);
names.set("staleResolution(state, event.resolvedAtMs)", "(= stale 1)");
for (const key of inputs.slice(1, 7)) names.set(`state.${key}`, key);
names.set("state.swapsCompleted", "swapsInWindow");
for (const [key, term] of Object.entries({
	proposedAtMs: "incomingProposal",
	completedAtMs: "completed",
	rolledBackAtMs: "rolledBack",
	resolvedAtMs: "resolved",
	incumbent: "incoming",
	restored: "restored",
	to: "to",
	targetWeightPercent: "weight",
	restoredTtlSeconds: "restoredTtl",
	ttlSeconds: "ttl",
	reason: "why",
	swapsInWindow: "count",
}))
	names.set(`event.${key}`, term);
names.set("windowed.swapsInWindow", "proposalReplay");
names.set("nextWindow.swapsInWindow", "completionReplay");
const emit = translator(names);

function fields(obj: ts.Expression) {
	ok(ts.isObjectLiteralExpression(obj));
	const values = new Map<string, ts.Expression>();
	for (const item of obj.properties) {
		ok(ts.isPropertyAssignment(item));
		const name = item.name.getText();
		ok(!values.has(name));
		values.set(name, item.initializer);
	}
	return values;
}
function reducers(file: string) {
	let table: ReturnType<typeof fields> | undefined;
	const isView = file === "model";
	const initial = isView ? "INITIAL_VIEW_STATE" : "INITIAL_TRAFFIC_ROUTE_STATE";
	const required = new Map([
		[initial, '{_tag:"Unregistered",}'],
		[isView ? "ZERO_SWAPS" : "ZERO_COUNT", "decodeNonNegativeCount(0)"],
		[
			"ZERO_WEIGHT",
			isView
				? "decodeRampWeightPercent(0)"
				: "Schema.decodeSync(RampWeightPercent)(0)",
		],
	]);
	function walk(node: ts.Node) {
		if (ts.isVariableDeclaration(node) && required.has(node.name.getText())) {
			strictEqual(
				node.initializer?.getText().replaceAll(/\s/g, ""),
				required.get(node.name.getText()),
			);
			required.delete(node.name.getText());
		}
		if (ts.isPropertyAssignment(node) && node.name.getText() === "evolve") {
			ok(ts.isObjectLiteralExpression(node.parent));
			strictEqual(fields(node.parent).get("initial")?.getText(), initial);
			ok(!table);
			table = fields(node.initializer);
		}
		ts.forEachChild(node, walk);
	}
	walk(parse(read(`../dist/domain/stations/${file}.js`)));
	strictEqual(required.size, 0);
	ok(table);
	return table;
}
function transition(fn: ts.Expression) {
	ok(ts.isArrowFunction(fn));
	deepStrictEqual(
		fn.parameters.map((x) => x.getText()),
		["state", "event"],
	);
	let guard = "false";
	let value = fn.body;
	if (ts.isBlock(value)) {
		const statements = [...value.statements];
		const first = statements[0];
		ok(first && ts.isIfStatement(first) && !first.elseStatement);
		guard = emit(first.expression);
		ok(
			ts.isBlock(first.thenStatement) &&
				first.thenStatement.statements.length === 1,
		);
		const skip = first.thenStatement.statements[0];
		ok(
			skip &&
				ts.isReturnStatement(skip) &&
				skip.expression?.getText() === "state",
		);
		const last = statements.at(-1);
		ok(last && ts.isReturnStatement(last) && last.expression);
		for (const middle of statements.slice(1, -1))
			ok(
				ts.isVariableStatement(middle) &&
					/^(const windowed = decayFlipWindow|const nextWindow = swapsAfterCompletion)/.test(
						middle.getText(),
					),
			);
		value = last.expression;
	}
	if (ts.isParenthesizedExpression(value)) value = value.expression;
	return { guard, values: fields(value) };
}
const aggregate = reducers("TrafficRoute.aggregate");
const view = reducers("model");
deepStrictEqual([...view.keys()].sort(), [...aggregate.keys()].sort());
strictEqual(view.size, 8);
ok(
	view.has("TrafficIncumbentRegistered") &&
		view.has("CutoverReconciliationRequired"),
);
const header = [
	"(set-logic QF_LIA)",
	...inputs.map((x) => `(declare-const ${x} Int)`),
	stationWindow,
	"(assert (and (>= phase 0) (< phase 6)))",
].join("\n");
function check(predicate: string) {
	return execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:20"], {
		input: `${header}\n(assert ${predicate})(check-sat)`,
		encoding: "utf8",
	}).trim();
}
for (const [name, fn] of view) {
	const source = aggregate.get(name);
	ok(source);
	const a = transition(source),
		v = transition(fn);
	const tag = a.values.get("_tag");
	ok(tag);
	const after = `(ite ${a.guard} phase ${emit(tag)})`;
	const staysRegistered = `(and (> ${after} 0) (< ${after} 6))`;
	strictEqual(
		check(`(and (> phase 0) (not ${staysRegistered}))`),
		"unsat",
		name,
	);
	if (name === "TrafficIncumbentRegistered")
		strictEqual(check(`(and (= phase 0) (distinct ${after} 1))`), "unsat");
	if (name === "CutoverReconciliationRequired")
		strictEqual(check(`(and (> phase 0) (distinct ${after} 5))`), "unsat");
	const equal = [`(= ${a.guard} ${v.guard})`];
	const keys = [
		"_tag",
		"incumbent",
		"challenger",
		"ttlSeconds",
		"targetWeightPercent",
		"reason",
		"swapsCompleted",
		"lastCompletedAtMs",
		"lastRollbackAtMs",
		"proposedAtMs",
	];
	for (const field of v.values.keys()) ok(keys.includes(field), field);
	for (const key of keys) {
		const left = a.values.get(key === "swapsCompleted" ? "swapsInWindow" : key);
		const right = v.values.get(key);
		if (!left && !right) continue;
		ok(left && right, `${name}.${key}`);
		equal.push(`(=> (not ${a.guard}) (= ${emit(left)} ${emit(right)}))`);
	}
	let emitted = "true";
	if (name === "BudgetMigrationProposed" || name === "CutoverCompleted") {
		const proposal = name === "BudgetMigrationProposed";
		const record = proposal ? "proposalRecord" : "completionRecord";
		const replay = proposal ? "proposalReplay" : "completionReplay";
		const expected = proposal ? "expectedProposal" : "expectedCompletion";
		const clock = proposal ? "incomingProposal" : "completed";
		emitted = `(and (= ${clock} commandTime) (= count ${record}))`;
		const valid = `(and (= count ${expected}) (= ${replay} ${expected}))`;
		const replayClock = `(= ${clock} commandTime)`;
		strictEqual(
			check(`(and ${replayClock} (distinct ${replay} ${expected}))`),
			"unsat",
			name,
		);
		strictEqual(
			check(`(and ${replayClock} (not ${a.guard}) (distinct count ${replay}))`),
			"sat",
			name,
		);
		equal.push(valid);
		for (const example of [
			"(and opened (= commandTime (+ start span)))",
			"(and opened (= commandTime (+ start span 1)) (= swapsInWindow 2))",
			"(and (not opened) (= swapsInWindow 0))",
		])
			strictEqual(
				check(`(and ${emitted} (not ${a.guard}) ${example} ${valid})`),
				"sat",
				name,
			);
		for (const change of [
			emitted.replace(record, "swapsInWindow"),
			emitted.replace("commandTime", "(+ commandTime 1)"),
			emitted.replace(record, `(+ ${record} 1)`),
		])
			strictEqual(
				check(`(and ${change} (not ${a.guard}) (not ${valid}))`),
				"sat",
				name,
			);
	}
	const mismatch = `(and ${emitted} (not (and ${equal.join(" ")})))`;
	strictEqual(check(mismatch), "unsat", name);
	strictEqual(
		check(mismatch.replace(/(\(=> \(not .*?\) \(= \d+ )\d+\)/, "$1(- 1))")),
		"sat",
		name,
	);
}
console.log(
	"All eight compiled station view transitions preserve the aggregate projection",
);
