import "./fleet-capacity.mts";
import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { matcher, parse, read, translator } from "./routing-syntax.mts";

const emit = translator(
	new Map(
		Object.entries({
			"state._tag": "phase",
			'"Unassigned"': "0",
			'"SwitchSealed"': "2",
			"rosterIncludes(cmd.members, cmd.active)": "(select roster candidate)",
			"rosterIncludes(state.members, cmd.target)": "(select roster candidate)",
			"cmd.target": "candidate",
			"state.active": "active",
			version: "version",
			"9007199254740991": "cap",
			"1": "1",
			"state.decidedAtMs": "decided",
			"state.marks.minDwellMs": "dwell",
			"cmd.nowMs": "now",
			'cmd.cause === "preference"': "preference",
			'cmd.cause === "exhaustion"': "exhaustion",
			'cmd.cause === "budget-cap"': "budget",
			"cmd.observedUtilization === null": "(not measured)",
			"cmd.observedUtilization": "utilization",
			"state.marks.switchAt": "high",
			"state.marks.switchBackBelow": "low",
			"cmd.failingForMs": "failed",
			"state.marks.failoverAfterMs": "timeout",
		}),
	),
);
const failures = [
	"FleetNotInitialized",
	"FleetSwitchAlreadyInFlight",
	"FleetMemberNotInRoster",
	"SwitchTargetMatchesActive",
	"FleetCapacityExceeded",
	"SwitchUtilizationThresholdNotReached",
	"MinimumDwellNotReached",
	"FailoverThresholdNotReached",
	"NoSwitchInFlight",
	"FleetAlreadyInitialized",
];
function lower(block: ts.Block, fallback?: string): string {
	let result = fallback;
	for (const stmt of [...block.statements].reverse()) {
		if (ts.isReturnStatement(stmt)) {
			const expr = stmt.expression;
			ok(expr);
			if (ts.isArrayLiteralExpression(expr)) {
				strictEqual(expr.elements.length, 1);
				result = "0";
			} else {
				ok(ts.isNewExpression(expr));
				const code = failures.indexOf(expr.expression.getText());
				ok(code >= 0);
				result = String(code + 1);
			}
		} else {
			ok(
				ts.isIfStatement(stmt) &&
					!stmt.elseStatement &&
					ts.isBlock(stmt.thenStatement) &&
					result,
			);
			const rejected = lower(stmt.thenStatement, result);
			result = `(ite ${emit(stmt.expression)} ${rejected} ${result})`;
		}
	}
	ok(result);
	return result;
}
let proof = read("FleetPolicy.smt2");
const required = new Map([
	[
		"rosterIncludes",
		"(members, member) => members.some((entry) => entry === member)",
	],
	["SwitchCause", 'Schema.Literals(["preference","exhaustion","budget-cap",])'],
	[
		"UnitFraction",
		'Schema.Finite.check(Schema.isGreaterThan(0),Schema.isLessThanOrEqualTo(1)).pipe(Schema.brand("UnitFraction"))',
	],
	[
		"RoutingHysteresisMarks",
		`Schema.Struct({
    switchAt: UnitFraction,
    switchBackBelow: UnitFraction,
    minDwellMs: NonNegativeMs,
    failoverAfterMs: NonNegativeMs,
}).check(Schema.makeFilter((marks) => marks.switchBackBelow < marks.switchAt, {
    title: "RoutingHysteresisMarks",
    description: $description,
})).pipe(Schema.brand("RoutingHysteresisMarks"))`,
	],
]);
for (const key of ["NonNegativeMs", "EpochMs", "EpochNumber"])
	required.set(
		key,
		`Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).pipe(Schema.brand("${key}"))`,
	);
function visit(n: ts.Node) {
	if (ts.isVariableDeclaration(n)) {
		const name = n.name.getText();
		const expected = required.get(name);
		if (expected) {
			const statement = parse(`const value=${expected};`).statements[0];
			ok(statement && ts.isVariableStatement(statement));
			const pattern = statement.declarationList.declarations[0]?.initializer;
			ok(n.initializer && pattern);
			const { match, capture } = matcher();
			match(pattern, n.initializer);
			if (name === "RoutingHysteresisMarks") {
				const description = capture.get("$description");
				ok(description && ts.isStringLiteral(description));
			}
			required.delete(name);
		}
	}
	if (ts.isPropertyAssignment(n) && n.name.getText() === "decide") {
		ok(ts.isObjectLiteralExpression(n.initializer));
		for (const item of n.initializer.properties) {
			ok(
				ts.isPropertyAssignment(item) &&
					ts.isArrowFunction(item.initializer) &&
					ts.isBlock(item.initializer.body),
			);
			proof = proof.replace(
				`@${item.name.getText()}`,
				lower(item.initializer.body),
			);
		}
	}
	ts.forEachChild(n, visit);
}
for (const file of ["ids", "FleetAssignment.aggregate"])
	visit(parse(read(`../dist/domain/backend-routing/${file}.js`)));
ok(required.size === 0 && !proof.includes("@"));
const solve = (input: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:15"], {
		input,
		encoding: "utf8",
	}).trim();
strictEqual(solve(proof), "sat\nunsat\nsat\nsat\nsat\nsat");
for (const [before, after] of [
	["(< utilization high)", "(<= utilization high)"],
	["(>= utilization low)", "(> utilization low)"],
	["(< failed timeout)", "(<= failed timeout)"],
	["(= candidate active)", "false"],
	["(not measured)", "false"],
	["(not (select roster candidate))", "false"],
	["(distinct phase 2)", "false"],
	["(ite (= phase 0) 1", "(ite (= phase 0) 2"],
] as const)
	strictEqual(
		solve(
			proof.replace(
				/^\(define-fun (initialize|propose|promote|finish|cancel) .*$/gm,
				(line) => line.replaceAll(before, after),
			),
		).split("\n")[1],
		"sat",
		before,
	);
console.log(
	"Five emitted fleet commands respect membership, hysteresis, dwell, failure duration and rejection precedence",
);
