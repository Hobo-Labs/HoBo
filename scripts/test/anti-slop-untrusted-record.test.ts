import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";

const ROOT = resolve(import.meta.dirname, "..", "..");
const OXLINT = join(ROOT, "node_modules", ".bin", "oxlint");
const PLUGIN = join(ROOT, "tools", "oxlint", "anti-slop", "index.ts");
const RULE = "no-untrusted-record-member-access";

const SHARED_TYPES = [
	"type JsonValue = string | number | boolean | null | JsonValue[] | JsonObject;",
	"type JsonObject = { [key: string]: JsonValue };",
	"declare const key: string;",
	"declare const text: string;",
];

const FLAGGED_CASES: readonly (readonly [string, string])[] = [
	["in on parsed JSON", "export const hasKey = key in JSON.parse(text);"],
	[
		"computed read on a JsonObject",
		"export const read = (record: JsonObject) => record[key];",
	],
	[
		"computed write on a Record of JsonValue",
		"export function write(out: Record<string, JsonValue>) { out[key] = 1; }",
	],
	[
		"Object.assign of parsed JSON",
		"export const merged = Object.assign({}, JSON.parse(text));",
	],
	["spread of parsed JSON", "export const copy = { ...JSON.parse(text) };"],
	[
		"iterated entry key written into an object literal",
		"export function sorted(entries: [string, number][]) { const out: { [name: string]: number } = {}; for (const [name, value] of entries) out[name] = value; return out; }",
	],
	[
		"literal member name",
		'export const read = (record: JsonObject) => record["constructor"];',
	],
];

const ALLOWED_CASES: readonly (readonly [string, string])[] = [
	[
		"read guarded by Object.hasOwn",
		"export const read = (record: JsonObject) => Object.hasOwn(record, key) ? record[key] : undefined;",
	],
	[
		"literal data key",
		'export const read = (record: JsonObject) => record["name"];',
	],
	["numeric index", "export const read = (record: JsonObject) => record[0];"],
	[
		"in with a literal data key",
		'export const hasName = "name" in JSON.parse(text);',
	],
	[
		"write to a null-prototype record",
		"export function write() { const out: Record<string, JsonValue> = Object.create(null); out[key] = 1; return out; }",
	],
	[
		"Map built from own entries",
		"export const fields = (record: JsonObject) => new Map(Object.entries(record)).get(key);",
	],
	[
		"Object.assign into a null-prototype target",
		"export const merged = Object.assign(Object.create(null), JSON.parse(text));",
	],
	[
		"entries rebuilt with Object.fromEntries",
		"export const sorted = (entries: [string, number][]) => Object.fromEntries([...entries].sort());",
	],
	[
		"iterated entry key written into a null-prototype record",
		"export function sorted(entries: [string, number][]) { const out: { [name: string]: number } = Object.create(null); for (const [name, value] of entries) out[name] = value; return out; }",
	],
	[
		"computed read on an unrelated record",
		"export const read = (record: Record<string, number>) => record[key];",
	],
];

let workdir = "";
let flaggedLinesByFile = new Map<string, number[]>();

function fixtureName(kind: string, index: number): string {
	return `${kind}-${index}.ts`;
}

function writeFixture(name: string, line: string): void {
	writeFileSync(join(workdir, name), `${[...SHARED_TYPES, line].join("\n")}\n`);
}

function lintFixtures(): Map<string, number[]> {
	const result = spawnSync(
		OXLINT,
		[
			"-c",
			join(workdir, "oxlint.config.json"),
			"--format=unix",
			"--threads=1",
			workdir,
		],
		{ cwd: workdir, encoding: "utf8" },
	);
	assert.equal(result.error, undefined, String(result.error));
	const byFile = new Map<string, number[]>();
	for (const output of result.stdout.split("\n")) {
		if (!output.includes(`anti-slop(${RULE})`)) continue;
		const [path = "", line = ""] = output.split(":");
		const name = path.slice(path.lastIndexOf("/") + 1);
		byFile.set(name, [...(byFile.get(name) ?? []), Number(line)]);
	}
	return byFile;
}

describe(`anti-slop/${RULE}`, () => {
	before(() => {
		workdir = mkdtempSync(join(tmpdir(), "anti-slop-untrusted-record-"));
		writeFileSync(
			join(workdir, "oxlint.config.json"),
			JSON.stringify({
				categories: { correctness: "off" },
				jsPlugins: [{ name: "anti-slop", specifier: PLUGIN }],
				rules: { [`anti-slop/${RULE}`]: "error" },
			}),
		);
		for (const [index, [, line]] of FLAGGED_CASES.entries())
			writeFixture(fixtureName("flagged", index), line);
		for (const [index, [, line]] of ALLOWED_CASES.entries())
			writeFixture(fixtureName("allowed", index), line);
		flaggedLinesByFile = lintFixtures();
	});

	after(() => rmSync(workdir, { recursive: true, force: true }));

	for (const [index, [name]] of FLAGGED_CASES.entries()) {
		it(`flags ${name}`, () => {
			assert.deepEqual(flaggedLinesByFile.get(fixtureName("flagged", index)), [
				SHARED_TYPES.length + 1,
			]);
		});
	}

	for (const [index, [name]] of ALLOWED_CASES.entries()) {
		it(`allows ${name}`, () => {
			assert.equal(
				flaggedLinesByFile.get(fixtureName("allowed", index)),
				undefined,
			);
		});
	}
});
