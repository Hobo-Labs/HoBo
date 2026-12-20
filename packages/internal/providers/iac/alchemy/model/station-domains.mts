import { ok, strictEqual, throws } from "node:assert/strict";
import ts from "typescript";
import { properties, schemaValue } from "./domain-schema.mts";
import { matcher, parse, read, replayExpression } from "./routing-syntax.mts";

function domains(source: string) {
	const file = parse(source);
	for (const [key, expected] of [
		[
			"CloudBackendId",
			'Schema.NonEmptyString.pipe(Schema.brand("CloudBackendId"))',
		],
		[
			"CloudBackendTarget",
			"Schema.Struct({provider:CloudProviderKind,backendId:CloudBackendId,})",
		],
		[
			"StabilityPolicy",
			"Schema.Struct({cooldownMs:NonNegativeMs,rollbackCooldownMs:NonNegativeMs,flipWindowMs:NonNegativeMs,maxSwapsPerWindow:PositiveSwapLimit,})",
		],
	] as const)
		replayExpression(schemaValue(file, key), expected);
	const { match, capture } = matcher();
	const pattern = parse(
		'export const TtlSeconds=Schema.Int.check(Schema.isGreaterThanOrEqualTo($floor)).pipe(Schema.brand("TtlSeconds"));',
	).statements[0];
	ok(pattern);
	match(pattern, schemaValue(file, "TtlSeconds").parent.parent.parent);
	const floor = capture.get("$floor");
	ok(floor && ts.isNumericLiteral(floor) && /^\d+$/.test(floor.getText()));
	const seconds = Number(floor.getText());
	ok(Number.isSafeInteger(seconds));
	for (const name of ["ProgressiveRampPlan", "LoweredTtlEvidence"] as const) {
		const filter = schemaValue(file, name);
		let count = 0;
		function visit(node: ts.Node) {
			if (
				ts.isCallExpression(node) &&
				node.expression.getText() === "Schema.makeFilter"
			) {
				count++;
				strictEqual(node.arguments.length, 2);
				const metadata = properties(node.arguments[1]);
				strictEqual(metadata.size, 2);
				strictEqual(metadata.get("title")?.getText(), JSON.stringify(name));
				const description = metadata.get("description");
				ok(description && ts.isStringLiteral(description));
			}
			ts.forEachChild(node, visit);
		}
		visit(filter);
		strictEqual(count, 1);
	}
	return String(seconds);
}
const source = read("../dist/domain/stations/ids.js");
export const ttlFloor = domains(source);
strictEqual(ttlFloor, "5");
for (const [before, after] of [
	[
		"isGreaterThanOrEqualTo(5))",
		"isGreaterThanOrEqualTo(5)).check(Schema.isLessThan(20))",
	],
	['Schema.brand("TtlSeconds")', 'Schema.brand("EpochMs")'],
	["export const TtlSeconds", "const TtlSeconds"],
	["cooldownMs: NonNegativeMs", "cooldownMs: EpochMs"],
	["rollbackCooldownMs: NonNegativeMs", "rollbackCooldownMs: NonEmptyReason"],
	["flipWindowMs: NonNegativeMs", "flipWindowMs: Schema.Int"],
	["backendId: CloudBackendId", "backendId: CloudProviderKind"],
	['Schema.brand("CloudBackendId")', 'Schema.brand("TrafficRouteId")'],
	["description: ", "description: effect() + "],
	['title: "LoweredTtlEvidence",', 'title: "LoweredTtlEvidence", extra: true,'],
] as const) {
	ok(source.includes(before), before);
	throws(
		() => domains(source.replace(before, after)),
		{ code: "ERR_ASSERTION" },
		before,
	);
}
strictEqual(
	domains(
		source.replace("isGreaterThanOrEqualTo(5)", "isGreaterThanOrEqualTo(6)"),
	),
	"6",
);
console.log(
	"Station TTL, cooldown, window and target fields use the verified arithmetic and identity domains",
);
