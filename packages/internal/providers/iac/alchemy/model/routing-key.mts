import { ok, strictEqual, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { FleetId } from "../dist/domain/backend-routing/ids.js";
import { RoutingSignal } from "../dist/domain/backend-routing/RoutingSignal.aggregate.js";
import { TrafficRouteId } from "../dist/domain/stations/ids.js";
import { TrafficRoute } from "../dist/domain/stations/TrafficRoute.aggregate.js";
import { schemaValue } from "./domain-schema.mts";
import { matcher, parse, read } from "./routing-syntax.mts";

const script = read("RoutingKey.smt2");
const prove = (first: number, last: number) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:10"], {
		input: script
			.replace("@first", String(first))
			.replace("@last", String(last)),
		encoding: "utf8",
	}).trim();
for (const [folder, name, codec] of [
	["backend-routing", "FleetId", FleetId],
	["stations", "TrafficRouteId", TrafficRouteId],
] as const) {
	const ids = parse(read("../dist/domain/" + folder + "/ids.js"));
	const expr = schemaValue(ids, name);
	const expected = schemaValue(
		parse(
			'const key=Schema.NonEmptyString.check(Schema.isPattern($range)).pipe(Schema.brand("' +
				name +
				'"));',
		),
		"key",
	);
	const { match, capture } = matcher();
	match(expected, expr);
	const literal = capture.get("$range");
	ok(literal && ts.isRegularExpressionLiteral(literal));
	const parts =
		/^\/\^\[\^\\u([0-9a-fA-F]{4})-\\u([0-9a-fA-F]{4})\]\+\$\/u$/.exec(
			literal.getText(),
		);
	ok(parts?.[1] && parts[2]);
	const first = Number.parseInt(parts[1], 16),
		last = Number.parseInt(parts[2], 16);
	strictEqual(prove(first, last), "unsat\nsat\nsat\nsat\nsat");
	for (const [a, b] of [
		[first - 1, last],
		[first + 1, last],
		[first, last - 1],
		[first, last + 1],
	] as const)
		strictEqual(prove(a, b).split("\n")[0], "sat");
	throws(() => codec.make(""));
	for (const key of [
		"a\ud800",
		"\udfff",
		"x\ud800y",
		"\udc00\ud800",
		"\ud800\ud801\udc00",
	]) {
		throws(() => encodeURIComponent(key), URIError);
		throws(() => codec.make(key));
	}
	for (const key of [
		"\0",
		"a/b%:",
		"\ud7ff",
		"\ue000",
		"\ud800\udc00",
		"\udbff\udfff",
		"🚄\n",
	])
		strictEqual(decodeURIComponent(encodeURIComponent(codec.make(key))), key);
}
for (const path of ["lib/Backfill.js", "src/Backfill.ts"]) {
	const source = read("../node_modules/@alchemy.run/domain/" + path);
	ok(source.includes("const enc = encodeURIComponent;"));
	ok(source.includes("enc(ref.id)"));
}
console.log(
	"Fleet and station identifier filters accept exactly nonempty URI-encodable UTF-16",
);
export function keyChecks(file: "TrafficRoute" | "RoutingSignal") {
	const station = file === "TrafficRoute";
	const aggregate = station ? TrafficRoute : RoutingSignal;
	const codec = station ? TrafficRouteId : FleetId;
	strictEqual(aggregate.definition.id, codec);
	const fields = [];
	for (const command of aggregate.definition.commands) {
		strictEqual(command.fields.aggregateId, codec);
		fields.push(
			command.tag +
				String.raw`.aggregateId: a string matching the RegExp ^[^\uD800-\uDFFF]+$`,
		);
	}
	return fields;
}
