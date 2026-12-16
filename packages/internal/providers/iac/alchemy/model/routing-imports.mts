import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { posix } from "node:path";
import ts from "typescript";
import { parse, read } from "./routing-syntax.mts";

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
function verify(modules: Map<string, ts.SourceFile>) {
	let count = 0;
	for (const [path, required] of Object.entries(expected)) {
		const file = modules.get(path);
		ok(file);
		const actual = new Map<string, string>();
		for (const node of file.statements) {
			if (!ts.isImportDeclaration(node)) continue;
			const spec = node.moduleSpecifier;
			const clause = node.importClause;
			ok(
				ts.isStringLiteral(spec) &&
					clause &&
					!clause.name &&
					!clause.isTypeOnly &&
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
