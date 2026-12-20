import { ok, strictEqual, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { matcher, parse, read, translator } from "./routing-syntax.mts";

const grammar =
	parse(String.raw`import { compareCodeUnits } from "@hobo/core/order";
import { acceptSynchronousTrue } from "@hobo/iac-alchemy-contracts/synchronous-result";
import { boundedFinancialReceipt } from "./financial-boundary.js";
const incomplete = (reason) => Object.freeze({ status: "coverage-incomplete", reason });
const validName = (value) => typeof value === "string" &&
value.length > 0 &&
value.length <= 200 &&
value.trim() === value &&
!/[\p{Cc}]/u.test(value);
const validBinding = (value) => value !== null &&
typeof value === "object" &&
validName(value.ownerId) &&
validName(value.bindingId) &&
["create", "update", "delete", "noop"].includes(value.action) &&
$kind && $lexical;
const key = (value) => JSON.stringify([value.ownerId, value.bindingId]);
const exactKeys = (value, keys) => !Array.isArray(value) &&
Object.keys(value).length === keys.length &&
keys.every((field) => Object.hasOwn(value, field));
export function assessBindingFinancialInventory(resourceIds, observations, declarations, verify) {
if (!boundedFinancialReceipt(resourceIds) ||
!boundedFinancialReceipt(observations) ||
!boundedFinancialReceipt(declarations))
return incomplete("invalid-inventory");
let owners;
let observed;
let declared;
try {
owners = structuredClone(resourceIds);
observed = structuredClone(observations);
declared = structuredClone(declarations);
}
catch {
return incomplete("invalid-inventory");
}
if (!Array.isArray(owners) ||
owners.length === 0 ||
owners.length > 256 ||
!Array.isArray(observed) ||
observed.length > 256 ||
!Array.isArray(declared) ||
declared.length > 256 ||
!Array.from(owners).every(validName) ||
new Set(owners).size !== owners.length ||
typeof verify !== "function")
return incomplete("invalid-inventory");
const ownerSet = new Set(owners);
const observedById = new Map();
for (const entry of observed) {
if (!validBinding(entry) ||
!ownerSet.has(entry.ownerId) ||
!exactKeys(entry, ["ownerId", "bindingId", "action", "fingerprint"]))
return incomplete("invalid-inventory");
const id = key(entry);
if ($duplicateObserved)
return incomplete("duplicate-observation");
observedById.set(id, entry);
}
const declaredById = new Map();
const subjects = [];
const subjectIds = new Set(owners);
for (const entry of declared) {
if (!validBinding(entry) || !ownerSet.has(entry.ownerId))
return incomplete("invalid-inventory");
const id = key(entry);
if ($duplicateDeclared)
return incomplete("duplicate-coverage");
if (entry.coverage === "separate") {
const value = entry.subject;
if (!exactKeys(entry, [
"ownerId",
"bindingId",
"action",
"fingerprint",
"coverage",
"subject",
]) ||
!value ||
typeof value !== "object" ||
!exactKeys(value, [
"resourceId",
"providerId",
"providerAccountRef",
"productId",
]) ||
!validName(value.resourceId) ||
!validName(value.providerId) ||
!validName(value.providerAccountRef) ||
!validName(value.productId))
return incomplete("invalid-inventory");
if ($collision)
return incomplete("subject-collision");
if ($full)
return incomplete("inventory-limit");
subjectIds.add(value.resourceId);
subjects.push(Object.freeze({ ...value }));
}
else if (entry.coverage !== "included" ||
!exactKeys(entry, [
"ownerId",
"bindingId",
"action",
"fingerprint",
"coverage",
]))
return incomplete("invalid-inventory");
declaredById.set(id, entry);
}
const entries = [];
for (const [id, entry] of observedById) {
const coverage = declaredById.get(id);
if ($missing)
return incomplete("missing-coverage");
if ($mismatch)
return incomplete("binding-mismatch");
declaredById.delete(id);
entries.push(coverage);
}
if ($extra)
return incomplete("unexpected-coverage");
const coverage = [];
entries.sort((a, b) => compareCodeUnits(a.ownerId, b.ownerId) ||
compareCodeUnits(a.bindingId, b.bindingId));
for (const entry of entries) {
const claim = Object.freeze(entry.coverage === "separate"
? { ...entry, subject: Object.freeze({ ...entry.subject }) }
: { ...entry });
try {
const result = verify(claim);
if ($denied)
return Object.freeze({
status: "coverage-unverified",
reason: result === false ? "denied" : "invalid-result",
});
}
catch {
return Object.freeze({
status: "coverage-unverified",
reason: "unavailable",
});
}
coverage.push(claim);
}
subjects.sort((a, b) => compareCodeUnits(a.resourceId, b.resourceId));
return Object.freeze({
status: "coverage-complete",
subjects: Object.freeze(subjects),
coverage: Object.freeze(coverage),
});
}`);
function lower(js: string) {
	const { capture, match } = matcher();
	const code = parse(js);
	ok(
		"parseDiagnostics" in code &&
			Array.isArray(code.parseDiagnostics) &&
			!code.parseDiagnostics.length,
	);
	match(grammar, code);
	const emit = translator(
		new Map([
			["observedById.has(id)", "observed"],
			["declaredById.has(id)", "declared"],
			["subjectIds.has(value.resourceId)", "collision"],
			["subjectIds.size", "resources"],
			["256", "256"],
			['typeof value.fingerprint === "string"', "isString"],
			["/^sha256:[0-9a-f]{64}$/u.test(value.fingerprint)", "lexical"],
			["coverage", "declared"],
			["coverage.action", "sameAction"],
			["entry.action", "true"],
			["coverage.fingerprint", "sameFingerprint"],
			["entry.fingerprint", "true"],
			["0", "0"],
			["true", "true"],
			["declaredById.size", "left"],
			["acceptSynchronousTrue(result)", "approved"],
		]),
	);
	return read("BindingInventory.smt2").replace(/@(\w+)/g, (_, key: string) => {
		const node = capture.get("$" + key);
		ok(node, key);
		return emit(node);
	});
}
const js = read("../dist/binding-financial-inventory.js");
const solve = (s: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:15"], {
		input: lower(s),
		encoding: "utf8",
	}).trim();
strictEqual(solve(js), "sat\nunsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	['typeof value.fingerprint === "string" &&', "true &&"],
	["observedById.has(id)", "!observedById.has(id)"],
	["declaredById.has(id)", "!declaredById.has(id)"],
	["subjectIds.has(value.resourceId)", "!subjectIds.has(value.resourceId)"],
	["subjectIds.size >= 256", "subjectIds.size > 256"],
	["!coverage)", "coverage)"],
	[
		"coverage.action !== entry.action ||",
		"coverage.action !== entry.action &&",
	],
	["declaredById.size !== 0", "declaredById.size < 0"],
	["!acceptSynchronousTrue(result)", "acceptSynchronousTrue(result)"],
] as const) {
	ok(js.includes(from), from);
	strictEqual(solve(js.replace(from, to)).split("\n")[1], "sat", from);
}
for (const [from, to] of [
	["[value.ownerId, value.bindingId]", "[value.ownerId]"],
	["subjects.push", "subjects.pop"],
	["observedById.set", "declaredById.set"],
	["declaredById.delete(id)", "declaredById.delete(entry)"],
	["entries.push(coverage)", "entries.push(entry)"],
	["verify(claim)", "true"],
	["coverage.push(claim)", "coverage.push(entry)"],
] as const) {
	ok(js.includes(from), from);
	throws(() => lower(js.replace(from, to)));
}
console.log(
	"Compiled binding inventory enforces unique matching coverage, separate subject capacity and synchronous verification",
);
