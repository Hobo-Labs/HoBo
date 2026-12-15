import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { parse, read, translator } from "./routing-syntax.mts";

const emit = translator(
	new Map(
		Object.entries({
			'"Failure"': "0",
			"lowered._tag": "lowerStatus",
			"lowered.success.waitedSeconds": "waited",
			"lowered.success.appliedTtlSeconds": "lowered",
			previousTtlSeconds: "previous",
			"applied._tag": "weightStatus",
			"applied.success.appliedWeightPercent": "actual",
			weightPercent: "requested",
			"restored._tag": "restoreStatus",
			"restored.success.restored": "restored",
			"ttlRestored.success.restoredAtMs": "restorationTime",
			"health.success.observedAtMs": "healthTime",
			"ttlRestored._tag": "ttlStatus",
			"ttlRestored.success.appliedTtlSeconds": "ttl",
		}),
	),
);
const checks = new Map<string, string>();
function reconciliation(branch: ts.Block) {
	const statements = branch.statements;
	const last = statements.at(-1),
		activity = statements.at(-2);
	ok(last && ts.isReturnStatement(last) && !last.expression);
	ok(activity && ts.isExpressionStatement(activity));
	const effect = activity.expression;
	ok(ts.isYieldExpression(effect) && effect.asteriskToken);
	const call = effect.expression;
	ok(
		call &&
			ts.isCallExpression(call) &&
			call.expression.getText() === "Activity.make",
	);
	const params = call.arguments[0];
	ok(params && ts.isObjectLiteralExpression(params));
	const execute = params.properties.find(
		(x) => x.name?.getText() === "execute",
	);
	ok(execute && ts.isPropertyAssignment(execute));
	const fn = execute.initializer;
	ok(
		ts.isCallExpression(fn) && fn.expression.getText() === "flagReconciliation",
	);
	ok(
		statements.length === 2 ||
			(statements.length === 3 &&
				statements[0] &&
				ts.isVariableStatement(statements[0])),
	);
}
function visit(node: ts.Node) {
	if (ts.isVariableStatement(node) && ts.isBlock(node.parent)) {
		const key = node.declarationList.declarations[0]?.name.getText();
		if (
			key &&
			["lowered", "applied", "restored", "ttlRestored"].includes(key)
		) {
			ok(!checks.has(key));
			const guards: string[] = [];
			const following = node.parent.statements.slice(
				node.parent.statements.indexOf(node) + 1,
			);
			const next = following.find((statement) => !ts.isIfStatement(statement));
			ok(next);
			const expected = new Map([
				["lowered", "record-ttl-lowered"],
				["applied", "record-ramp-"],
				["restored", "restore-ttl-"],
				["ttlRestored", "record-rollback-"],
			]);
			const label = expected.get(key);
			ok(label && next.getText().includes(label));
			for (const stmt of following) {
				if (stmt === next) break;
				ok(
					ts.isIfStatement(stmt) &&
						!stmt.elseStatement &&
						ts.isBlock(stmt.thenStatement),
				);
				reconciliation(stmt.thenStatement);
				guards.push(emit(stmt.expression));
			}
			checks.set(key, `(not (or false ${guards.join(" ")}))`);
		}
	}
	ts.forEachChild(node, visit);
}
visit(parse(read("../dist/domain/stations/ProgressiveCutover.saga.js")));
strictEqual(checks.size, 4);
const source = read("StationReceipts.smt2").replace(
	/@(\w+)/g,
	(_, key: string) => {
		const guard = checks.get(key);
		ok(guard);
		return guard;
	},
);
function run(body: string) {
	return execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:20"], {
		input: body,
		encoding: "utf8",
	}).trim();
}
strictEqual(run(source), "sat\nunsat\nsat\nsat\nsat");
for (const term of [
	"(< restorationTime healthTime)",
	"(< waited previous)",
	"(>= lowered previous)",
	"(distinct actual requested)",
	"(not restored)",
	"(distinct ttl previous)",
	"(= lowerStatus 0)",
	"(= weightStatus 0)",
	"(= restoreStatus 0)",
	"(= ttlStatus 0)",
]) {
	strictEqual(run(source.replace(term, "false")).split("\n")[1], "sat", term);
}
console.log(
	"Compiled cutover receipt gates prove TTL, weight and rollback evidence",
);
