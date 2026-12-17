import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import ts from "typescript";
import {
	contract,
	members,
	properties,
	receiptFields,
} from "./domain-schema.mts";
import { matcher, parse, read } from "./routing-syntax.mts";

function verify(source: string) {
	const file = parse(source);
	const saga = contract(file, "ExecuteProgressiveCutover", "Domain.Saga");
	deepStrictEqual([...saga.keys()], ["key", "input", "rejects"]);
	strictEqual(saga.get("key")?.getText(), "Schema.NonEmptyString");
	deepStrictEqual(members(saga.get("rejects")), [
		"CutoverNotInProgress",
		"CutoverPreconditionRefused",
	]);
	const inputs = receiptFields(saga.get("input"));
	deepStrictEqual(Object.fromEntries(inputs), {
		proposalVersion: "Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))",
		routeId: "TrafficRouteId",
		to: "CloudBackendTarget",
		rampPlan: "ProgressiveRampPlan",
		lowTtlSeconds: "TtlSeconds",
		previousTtlSeconds: "TtlSeconds",
		proposedAtMs: "EpochMs",
	});
	const error = contract(file, "RoutingMutationAmbiguous", "Domain.Rejection");
	deepStrictEqual([...error.keys()], ["reason"]);
	strictEqual(error.get("reason")?.getText(), "NonEmptyReason");
	const backend = contract(
		file,
		"TrafficRoutingBackend",
		"Domain.ExternalSystem",
	);
	const health = properties(backend.get("observeHealth"));
	const origins = new Map(inputs);
	origins.set("key", "TrafficRouteId");
	origins.set("weightPercent", "RampWeightPercent");
	const summary = receiptFields(health.get("success")).get("summary");
	strictEqual(summary, "NonEmptyReason");
	origins.set("health.success.summary", summary);
	const weight = { routeId: "key", to: "to", weightPercent: "weightPercent" };
	const requests = new Map<string, Record<string, string>>([
		[
			"lowerTtl",
			{
				routeId: "key",
				ttlSeconds: "lowTtlSeconds",
				previousTtlSeconds: "previousTtlSeconds",
			},
		],
		["applyWeight", weight],
		["observeHealth", weight],
		["restoreIncumbent", { routeId: "key", reason: "health.success.summary" }],
		["restoreTtl", { routeId: "key", ttlSeconds: "previousTtlSeconds" }],
	]);
	deepStrictEqual([...backend.keys()], [...requests.keys()]);
	const pending = new Map<string, number>();
	for (const [name, fields] of requests) {
		const op = properties(backend.get(name));
		deepStrictEqual([...op.keys()], ["args", "success", "error"]);
		const declared = receiptFields(op.get("args"));
		strictEqual(declared.size, Object.keys(fields).length);
		for (const [key, expr] of Object.entries(fields)) {
			const schema = origins.get(expr);
			ok(schema);
			strictEqual(declared.get(key), schema, key);
		}
		pending.set(name, name === "restoreTtl" ? 2 : 1);
	}
	const live = file.statements.filter((s) => !ts.isImportDeclaration(s));
	strictEqual(live.length, 4);
	const registration = live[3];
	ok(registration && ts.isVariableStatement(registration));
	const loops: ts.ForOfStatement[] = [];
	let inputsBound = false;
	const locals = new Set(["health", "backend", "weightPercent"]);
	function visit(node: ts.Node) {
		if (ts.isForOfStatement(node)) loops.push(node);
		if (ts.isVariableDeclaration(node)) {
			ok(ts.isIdentifier(node.name));
			const name = node.name.text;
			if (name === "health") {
				ok(
					ts.isVariableDeclarationList(node.parent) &&
						node.parent.flags & ts.NodeFlags.Const,
				);
				const expression = node.initializer;
				ok(
					expression &&
						ts.isYieldExpression(expression) &&
						expression.asteriskToken,
				);
				const { match, capture } = matcher();
				const fn = parse(
					"function* inspect(){const health = yield* Activity.make($config).pipe(Effect.result);}",
				).statements[0];
				ok(fn && ts.isFunctionDeclaration(fn));
				const pattern = fn.body?.statements[0];
				ok(pattern && ts.isVariableStatement(pattern));
				match(pattern, node.parent.parent);
				const execute = properties(capture.get("$config")).get("execute");
				ok(execute && ts.isCallExpression(execute));
				strictEqual(execute.expression.getText(), "backend.observeHealth");
			}
			if (origins.has(name) || name === "backend" || name === "health")
				ok(locals.delete(name), name);
		}
		if (
			ts.isIdentifier(node) &&
			node.text === "backend" &&
			!(ts.isVariableDeclaration(node.parent) && node.parent.name === node)
		) {
			const access = node.parent;
			ok(
				ts.isPropertyAccessExpression(access) &&
					access.expression === node &&
					ts.isCallExpression(access.parent) &&
					access.parent.expression === access,
			);
		}
		if (ts.isParameter(node) && ts.isObjectBindingPattern(node.name)) {
			ok(!inputsBound);
			inputsBound = true;
		} else if (ts.isParameter(node))
			ok(["reason", "receipt"].includes(node.name.getText()));
		if (
			ts.isBinaryExpression(node) &&
			node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
			node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
		)
			ok(
				["expectedVersion", "lastObserved", "recorded"].includes(
					node.left.getText(),
				),
			);
		ok(
			!ts.isPostfixUnaryExpression(node) &&
				!(
					ts.isPrefixUnaryExpression(node) &&
					node.operator !== ts.SyntaxKind.ExclamationToken
				),
		);
		if (
			ts.isCallExpression(node) &&
			ts.isPropertyAccessExpression(node.expression) &&
			node.expression.expression.getText() === "backend"
		) {
			const name = node.expression.name.text;
			const count = pending.get(name);
			const request = requests.get(name);
			ok(
				count &&
					request &&
					!node.questionDotToken &&
					!node.expression.questionDotToken,
			);
			pending.set(name, count - 1);
			strictEqual(node.arguments.length, 1);
			const arg = node.arguments[0];
			ok(arg && ts.isObjectLiteralExpression(arg));
			const fields = new Map<string, string>();
			for (const prop of arg.properties) {
				ok(
					(ts.isPropertyAssignment(prop) ||
						ts.isShorthandPropertyAssignment(prop)) &&
						ts.isIdentifier(prop.name),
				);
				ok(!fields.has(prop.name.text));
				if (ts.isShorthandPropertyAssignment(prop))
					ok(!prop.objectAssignmentInitializer);
				fields.set(
					prop.name.text,
					ts.isPropertyAssignment(prop)
						? prop.initializer.getText()
						: prop.name.text,
				);
			}
			deepStrictEqual(fields, new Map(Object.entries(request)));
		}
		ts.forEachChild(node, visit);
	}
	visit(registration);
	strictEqual(locals.size, 0);
	ok([...pending.values()].every((n) => n === 0));
	const loop = loops[0];
	ok(loops.length === 1 && loop && ts.isBlock(loop.parent));
	strictEqual(loop.expression.getText(), "rampPlan");
	strictEqual(loop.initializer.getText(), "const weightPercent");
	const block = loop.parent;
	const header =
		source.slice(registration.getStart(), block.getStart()) +
		"{}" +
		source.slice(block.end, registration.end);
	matcher().match(
		parse(`export const ExecuteProgressiveCutoverLive = ExecuteProgressiveCutover.toLayer(Effect.gen(function*(){
 const routes=yield* TrafficRoute;
 const backend=yield* TrafficRoutingBackend;
 return Effect.fn(function*({routeId:key,proposalVersion,to,rampPlan,lowTtlSeconds,previousTtlSeconds,proposedAtMs,}){});
 }));`),
		parse(header),
	);
}
const source = read("../dist/domain/stations/ProgressiveCutover.saga.js");
verify(source);
for (const [before, after] of [
	["let recorded = false;", "let recorded = false; key = to;"],
	["let recorded = false;", "let recorded = false; const copy = backend;"],
	["const health = yield*", "const other = yield*"],
	[
		"let recorded = false;",
		"let recorded = false; const previousTtlSeconds = 1;",
	],
	["ttlSeconds: TtlSeconds", "ttlSeconds: EpochMs"],
	["lowTtlSeconds: TtlSeconds", "lowTtlSeconds: EpochMs"],
	["reason: NonEmptyReason", "reason: EpochMs"],
	["routeId: key, proposalVersion", "routeId: other, proposalVersion"],
	["yield* TrafficRoutingBackend", "yield* TrafficRoute"],
	["ttlSeconds: previousTtlSeconds", "ttlSeconds: lowTtlSeconds"],
	["reason: health.success.summary", "reason: key"],
	[
		"routeId: key,\n                ttlSeconds: lowTtlSeconds",
		"routeId: key,\n                ttlSeconds: previousTtlSeconds",
	],
] as const) {
	ok(source.includes(before), before);
	throws(
		() => verify(source.replace(before, after)),
		{ code: "ERR_ASSERTION" },
		before,
	);
}
console.log(
	"All six backend requests match their registered cutover argument schemas and origins",
);
