import "./station-run.mts";
import "./station-activities.mts";
import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { matcher, parse, read } from "./routing-syntax.mts";

const { match, capture } = matcher();
const pattern = parse(
	'runCutover.start(`${String(envelope.seq).padStart($width, "0")}/${source.id}`, $input)',
).statements[0];
ok(pattern && ts.isExpressionStatement(pattern));
let starts = 0;
function inspect(node: ts.Node) {
	if (
		ts.isCallExpression(node) &&
		node.expression.getText() === "runCutover.start"
	) {
		ok(pattern && ts.isExpressionStatement(pattern));
		match(pattern.expression, node);
		starts++;
		const input = capture.get("$input");
		ok(input && ts.isObjectLiteralExpression(input));
		const contract = parse(`const input={
 routeId:source.id,proposalVersion:envelope.seq,to:event.to,rampPlan:DEFAULT_RAMP_PLAN,
 lowTtlSeconds:decodeTtlSeconds(requestedTtl(event.previousTtlSeconds)),
 previousTtlSeconds:event.previousTtlSeconds,proposedAtMs:event.proposedAtMs,};`)
			.statements[0];
		ok(contract && ts.isVariableStatement(contract));
		const fields = contract.declarationList.declarations[0]?.initializer;
		ok(fields);
		match(fields, input);
	}
	ts.forEachChild(node, inspect);
}
inspect(parse(read("../dist/domain/stations/model.js")));
strictEqual(starts, 1);
const width = capture.get("$width");
ok(width && ts.isNumericLiteral(width));
const digits = Number(width.text);
strictEqual(digits, 16);
function run(key: string, places = digits) {
	return execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:15"], {
		encoding: "utf8",
		input: read("SagaKey.smt2")
			.replace("@key", key)
			.replace("@bound", String(10n ** BigInt(places))),
	}).trim();
}
const key = '(str.++ seq "/" route)';
strictEqual(run(key), "sat\nunsat\nsat\nsat\nunsat");
for (const field of ["seq", "route"])
	strictEqual(run(field).split("\n")[1], "sat");
strictEqual(run(key, 15).split("\n").at(-1), "sat");
console.log(
	"Saga keys distinguish event sequences and route identities under replay",
);
let bound = 0;
function receiver(node: ts.Node) {
	if (ts.isCallExpression(node) && node.expression.getText() === "Effect.fn") {
		const fn = node.arguments[0];
		ok(fn && ts.isFunctionExpression(fn));
		const payload = fn.parameters[0]?.name;
		ok(payload && ts.isObjectBindingPattern(payload));
		strictEqual(
			payload.getText().replace(/\s/g, ""),
			"{routeId:key,proposalVersion,to,rampPlan,lowTtlSeconds,previousTtlSeconds,proposedAtMs,}",
		);
		bound++;
	}
	ts.forEachChild(node, receiver);
}
receiver(parse(read("../dist/domain/stations/ProgressiveCutover.saga.js")));
strictEqual(bound, 1);

const bounds = Array.from(
	{ length: digits + 1 },
	(_, index) => 10n ** BigInt(digits - index),
);
strictEqual(bounds.at(-1), 1n);
const top = bounds[0];
ok(top);
const proof = read("SagaDigits.smt2");
const solve = (input: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:15"], {
		input,
		encoding: "utf8",
	}).trim();
for (const [index, place] of bounds.slice(1).entries()) {
	const upper = bounds[index];
	ok(upper);
	const instance: string = proof
		.replaceAll("@place", String(place))
		.replaceAll("@upper", String(upper))
		.replaceAll("@bound", String(top));
	strictEqual(solve(instance), "unsat\nsat\nsat\nsat", String(place));
	const mutations: readonly (readonly [string, string])[] = [
		["(mod (lower n) 10)", "(mod (lower n) 9)"],
		["(* 10 (upper n))", "(+ 1 (* 10 (upper n)))"],
		["(< (digit x) (digit y))", "(<= (digit x) (digit y))"],
		["(div x " + top + ")", "(div x " + top / 10n + ")"],
		...(index + 1 < digits
			? [[" 0 (mod (lower n)", " 1 (mod (lower n)"] as const]
			: []),
	];
	for (const [from, to] of mutations) {
		ok(instance.includes(from), from);
		strictEqual(solve(instance.replace(from, to)).split("\n")[0], "sat", from);
	}
}
console.log(
	"All sixteen decimal positions preserve safe stream version identity and order in padded saga keys",
);
