import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { posix } from "node:path";
import ts from "typescript";
import { parse, read, replayConstant } from "./routing-syntax.mts";

const schema = { "effect/Schema": "*Schema" };
const aggregate = { ...schema, "@alchemy.run/domain": "*Domain" };
const view = { ...aggregate, "../view-sequence.js": "requireNextSequence" };
const cutover = { ...aggregate, "effect/Effect": "*Effect" };
const expected = {
	"view-sequence.js": {},
	"backend-routing/ids.js": schema,
	"stations/ids.js": schema,
	"backend-routing/FleetAssignment.aggregate.js": {
		...aggregate,
		"./ids.js":
			"decodeEpochMs decodeEpochNumber EpochMs EpochNumber FleetId FleetMemberName NonEmptyReason NonNegativeMs RoutingHysteresisMarks SwitchCause UnitFraction",
	},
	"backend-routing/RoutingSignal.aggregate.js": {
		...aggregate,
		"./ids.js": "EpochNumber FleetId",
	},
	"backend-routing/model.js": {
		...view,
		"./ids.js": "EpochMs EpochNumber FleetMemberName NonEmptyReason",
		"./FleetAssignment.aggregate.js": "FleetAssignment",
	},
	"stations/TrafficRoute.aggregate.js": {
		...aggregate,
		"./ids.js":
			"CloudBackendTarget CutoverPhase CutoverRefusalReason decodeEpochMs decodeNonNegativeCount EpochMs NonEmptyReason NonNegativeCount RampWeightPercent requestedTtl StabilityPolicy TrafficRouteId TtlObservation TtlSeconds",
	},
	"stations/ProgressiveCutover.saga.js": {
		...cutover,
		"effect/workflow": "Activity",
		"./ids.js":
			"CloudBackendTarget decodeLoweredTtlEvidence decodeNonNegativeSeconds EpochMs NonEmptyReason ProgressiveRampPlan RampWeightPercent TrafficRouteId TtlSeconds",
		"./TrafficRoute.aggregate.js":
			"CompleteTrafficCutover CutoverNotInProgress CutoverPreconditionRefused FlagCutoverReconciliation RecordRampStep RecordTtlLowered RollbackTrafficCutover TrafficRoute",
	},
	"stations/model.js": {
		...view,
		...cutover,
		"effect/Layer": "*Layer",
		"../backend-routing/RoutingSignal.aggregate.js": "RoutingSignal",
		"./ids.js":
			"CloudBackendTarget decodeNonNegativeCount decodeProgressiveRampPlan decodeRampWeightPercent decodeTtlSeconds EpochMs NonEmptyReason NonNegativeCount RampWeightPercent requestedTtl TtlSeconds",
		"./ProgressiveCutover.saga.js":
			"ExecuteProgressiveCutover ExecuteProgressiveCutoverLive",
		"./TrafficRoute.aggregate.js":
			"BudgetMigrationProposed staleResolution TrafficRoute",
	},
};
const files = new Map(
	Object.keys(expected).map((path) => [
		path,
		parse(read("../dist/domain/" + path)),
	]),
);
function exported(file: ts.SourceFile, name: string) {
	const matches = file.statements.filter((s) => {
		if (
			!ts.canHaveModifiers(s) ||
			!ts
				.getModifiers(s)
				?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ||
			ts.getModifiers(s)?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)
		)
			return false;
		if (ts.isVariableStatement(s))
			return (
				!!(s.declarationList.flags & ts.NodeFlags.Const) &&
				s.declarationList.declarations.some(
					(d) => d.name.getText() === name && d.initializer,
				)
			);
		return (
			(ts.isClassDeclaration(s) || ts.isFunctionDeclaration(s)) &&
			s.name?.text === name
		);
	});
	strictEqual(matches.length, 1, name);
}
function schemas(file: ts.SourceFile, fleet: boolean) {
	const id = fleet ? "FleetId" : "TrafficRouteId";
	const required = new Map([
		[
			id,
			String.raw`Schema.NonEmptyString.check(Schema.isPattern(/^[^\uD800-\uDFFF]+$/u)).pipe(Schema.brand("${id}"))`,
		],
		[
			"NonEmptyReason",
			'Schema.NonEmptyString.pipe(Schema.brand("NonEmptyReason"))',
		],
	]);
	if (fleet)
		required.set(
			"FleetMemberName",
			'Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,62}$/u)).pipe(Schema.brand("FleetMemberName"))',
		);
	else {
		for (const key of [
			"EpochMs",
			"NonNegativeMs",
			"NonNegativeCount",
			"NonNegativeSeconds",
			"PositiveSwapLimit",
		])
			required.set(
				key,
				`Schema.Int.check(Schema.isGreaterThanOrEqualTo(${key === "PositiveSwapLimit" ? 1 : 0})).pipe(Schema.brand("${key}"))`,
			);
		required.set(
			"TtlObservation",
			"Schema.Struct({previousTtlSeconds:TtlSeconds,loweredTtlSeconds:TtlSeconds,waitedSeconds:NonNegativeSeconds,})",
		);
	}
	const names = fleet
		? "FleetMemberName NonNegativeMicros NonNegativeUnitPriceMicros NonNegativeUsage NonNegativeMs EpochMs EpochNumber HysteresisFactor UnitFraction RoutingHysteresisMarks TypedFleetAllowance FleetRouteDecision"
		: "TtlSeconds RampWeightPercent NonNegativeMs NonNegativeSeconds EpochMs NonNegativeCount PositiveSwapLimit ProgressiveRampPlan LoweredTtlEvidence";
	for (const key of names.split(" ")) {
		exported(file, key);
		required.set("decode" + key, `Schema.decodeSync(${key})`);
	}
	for (const node of file.statements) {
		if (!ts.isVariableStatement(node)) continue;
		for (const declaration of node.declarationList.declarations) {
			const key = declaration.name.getText();
			if (!required.has(key) && !key.startsWith("decode")) continue;
			exported(file, key);
			replayConstant(declaration, required.get(key));
			required.delete(key);
		}
	}
	strictEqual(required.size, 0);
}
function verify(modules: Map<string, ts.SourceFile>) {
	let count = 0;
	for (const [path, required] of Object.entries(expected)) {
		const file = modules.get(path);
		ok(file);
		if (path.endsWith("/ids.js"))
			schemas(file, path.startsWith("backend-routing/"));
		const actual = new Map<string, string>();
		for (const node of file.statements) {
			if (!ts.isImportDeclaration(node)) continue;
			const spec = node.moduleSpecifier;
			const clause = node.importClause;
			ok(
				ts.isStringLiteral(spec) &&
					clause &&
					!clause.name &&
					clause.phaseModifier !== ts.SyntaxKind.TypeKeyword &&
					!node.attributes,
			);
			const bindings = clause.namedBindings;
			ok(bindings && !actual.has(spec.text));
			if (ts.isNamespaceImport(bindings)) {
				actual.set(spec.text, "*" + bindings.name.text);
				continue;
			}
			const names = bindings.elements.map((item) => {
				ok(!item.propertyName && !item.isTypeOnly);
				const name = item.name.text;
				if (spec.text.startsWith(".")) {
					const target = modules.get(
						posix.join(posix.dirname(path), spec.text),
					);
					ok(target, spec.text);
					exported(target, name);
					count++;
				}
				return name;
			});
			actual.set(spec.text, names.sort().join(" "));
		}
		deepStrictEqual(
			actual,
			new Map(
				Object.entries(required).map(([key, value]) => [
					key,
					value.split(" ").sort().join(" "),
				]),
			),
			path,
		);
	}
	return count;
}
const count = verify(files);
for (const [file, from, to] of [
	[
		"backend-routing/FleetAssignment.aggregate.js",
		", EpochMs,",
		", NonEmptyReason as EpochMs,",
	],
	["backend-routing/model.js", "./ids.js", "../stations/ids.js"],
	[
		"stations/model.js",
		"BudgetMigrationProposed, staleResolution,",
		"BudgetMigrationProposed,",
	],
	[
		"backend-routing/ids.js",
		"Schema.decodeSync(EpochMs)",
		"Schema.decodeSync(NonEmptyReason)",
	],
	["backend-routing/ids.js", "Schema.decodeSync(EpochNumber)", "(n) => n + 1"],
	["backend-routing/ids.js", "{0,62}", "{0,63}"],
	[
		"stations/ids.js",
		"Schema.decodeSync(LoweredTtlEvidence)",
		"Schema.decodeSync(TtlObservation)",
	],
	[
		"stations/ids.js",
		"waitedSeconds: NonNegativeSeconds",
		"waitedSeconds: EpochMs",
	],
	[
		"stations/ids.js",
		"Schema.isGreaterThanOrEqualTo(0)",
		"Schema.isGreaterThanOrEqualTo(-1)",
	],
	["stations/ids.js", "export const EpochMs", "const EpochMs"],
	["stations/TrafficRoute.aggregate.js", "effect/Schema", "effect/Effect"],
	["stations/ProgressiveCutover.saga.js", "Activity }", "Other as Activity }"],
	["view-sequence.js", "export function", "export default function"],
] as const) {
	const source = files.get(file)?.getFullText();
	ok(source?.includes(from));
	ok(source);
	throws(
		() => verify(new Map(files).set(file, parse(source.replace(from, to)))),
		{ code: "ERR_ASSERTION" },
		from,
	);
}
console.log(
	count,
	"local domain imports resolve to verified declarations across",
	files.size,
	"modules",
);
