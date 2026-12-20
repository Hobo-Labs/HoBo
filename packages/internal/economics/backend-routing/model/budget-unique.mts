import { ok, strictEqual, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { bind, parse } from "@hobo/economics-calculator/model/bind";

const read = (file: string) =>
	readFileSync(new URL(file, import.meta.url), "utf8");
const core = JSON.parse(read("../node_modules/@hobo/core/package.json"));
strictEqual(
	core.exports["./collect-unique"].default,
	"./dist/collect-unique.js",
);
const helper = `export class DuplicateKeyConflict extends Error {
 key; first; second;
 constructor(key,first,second){
 super($message);
 this.name="DuplicateKeyConflict";this.key=key;this.first=first;this.second=second;
 }
}
export function collectUnique(items, key, equivalent) {
    const firstByKey = new Map();
    const duplicateKeys = new Set();
    for (const item of items) {
        const itemKey = key(item);
        const recorded = firstByKey.get(itemKey);
        if (recorded === undefined) {
            firstByKey.set(itemKey, [item]);
            continue;
        }
        const [first] = recorded;
        if (!equivalent(first, item))
            return {
                kind: "conflict",
                error: new DuplicateKeyConflict(itemKey, first, item),
            };
        duplicateKeys.add(itemKey);
    }
    const entries = new Map();
    for (const [itemKey, [item]] of firstByKey)
        entries.set(itemKey, item);
    return duplicateKeys.size === 0
        ? { kind: "ok", entries }
        : {
            kind: "identical-duplicate",
            entries,
            duplicateKeys: [...duplicateKeys],
        };
}`;
const emitted = read("../node_modules/@hobo/core/dist/collect-unique.js");
const expected = parse(helper);
bind(expected, parse(emitted), new Map());
for (const [from, to] of [
	["recorded === undefined", "recorded !== undefined"],
	["!equivalent(first, item)", "equivalent(first, item)"],
	["firstByKey.set(itemKey, [item])", "firstByKey.set(itemKey, [undefined])"],
] as const) {
	ok(emitted.includes(from), from);
	throws(() => bind(expected, parse(emitted.replace(from, to)), new Map()));
}
const proof = read("BudgetFirstPosition.smt2");
const run = (input: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:30"], {
		input,
		encoding: "utf8",
	}).trim();
strictEqual(run(proof), "unsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(and present watched (not sameOffer)))", "(and present watched false))"],
	["(and present watched (not sameOffer)))", "(and present watched))"],
	["(ite present first cursor))", "(ite watched cursor first))"],
] as const) {
	ok(proof.includes(from), from);
	strictEqual(run(proof.replace(from, to)).split("\n")[0], "sat", from);
}
console.log(
	"Unique offer keys keep the first position, accept the same object and reject conflicting objects",
);
