import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { FLEET_USAGE_UNITS } from "@hobo/economics-backend-routing";
import { solveSmt } from "@hobo/model-check/smt";
import "../../../economics/backend-routing/model/billing-month.mts";

const contract = "data-models/postgres_fleet";
const definition = execFileSync(
	"cue",
	["def", `${contract}.cue`, "-e", "#PostgresFleetUsage"],
	{ encoding: "utf8" },
);
const fields =
	/^_#def\s+_#def:\s*\{\s*period:\s*=~"\^\[1-9\]\[0-9\]\{(\d),(\d)\}-\(0\[(\d)-9\]\|1\[0-(\d)\]\)\$"\s*unit:\s*([^\n]+)\s*used:\s*(?:uint|>=0 & int) & <=([0-9]+)\s*\}\s*$/u.exec(
		definition.replaceAll(/\s+/gu, " "),
	);
ok(fields, definition);
const [, min, max, low, high, tags, maximum] = fields;
ok(min && max && low && high && tags && maximum && Number(min) <= Number(max));
const proof = readFileSync(new URL("UsageMonth.smt2", import.meta.url), "utf8")
	.replace("@yearMin", String(10 ** Number(min)))
	.replace("@yearLimit", String(10 ** (Number(max) + 1)))
	.replace("@low", low)
	.replace("@high", high)
	.replace("@maximum", maximum);
const check = (input: string) =>
	solveSmt(30, {
		input,
		encoding: "utf8",
	}).trim();
strictEqual(check(proof), "unsat\nunsat\nsat\nsat");
for (const [from, to] of [
	["1000 year", "10000 year"],
	["year 1000000", "year 100000"],
	["(<= 1 (mod", "(<= 2 (mod"],
	["(mod month 10) 2", "(mod month 10) 1"],
	["used 9007199254740991", "used 9007199254740990"],
] as const)
	strictEqual(check(proof.replace(from, to)).split("\n")[0], "sat", from);
const wire = JSON.parse(
	execFileSync(
		"buf",
		[
			"build",
			`${contract}.proto`,
			"--as-file-descriptor-set",
			"-o",
			"-#format=json",
		],
		{ encoding: "utf8" },
	),
).file[0];
const usage = wire.messageType.find(
	(item: { name: string }) => item.name === "PostgresFleetUsage",
);
deepStrictEqual(
	usage.field.map(
		(field: {
			name: string;
			number: number;
			type: string;
			typeName?: string;
		}) => [field.name, field.number, field.type, field.typeName],
	),
	[
		["period", 1, "TYPE_STRING", undefined],
		[
			"unit",
			2,
			"TYPE_ENUM",
			".hobo.data.postgres.fleet.PostgresFleetUsageUnit",
		],
		["used", 3, "TYPE_UINT64", undefined],
	],
);
const units = wire.enumType.find(
	(item: { name: string }) => item.name === "PostgresFleetUsageUnit",
);
const names = tags.split(" | ").map((value) => JSON.parse(value));
deepStrictEqual(
	units.value,
	["unspecified", ...FLEET_USAGE_UNITS].map((name, index) => ({
		name: `POSTGRES_FLEET_USAGE_UNIT_${name.replaceAll("-", "_").toUpperCase()}`,
		number: index,
	})),
);
deepStrictEqual(
	names,
	units.value
		.slice(1)
		.map(({ name }: { name: string }) =>
			name
				.slice("POSTGRES_FLEET_USAGE_UNIT_".length)
				.toLowerCase()
				.replaceAll("_", "-"),
		),
);
console.log(
	"Every UTC billing month, admitted count and fleet unit fits the PostgreSQL usage wire contract",
);
