import { ok, strictEqual, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { bind, parse } from "../../../economics/calculator/model/bind.mts";

const read = (name: string) =>
	readFileSync(new URL(name, import.meta.url), "utf8");
const model = read("UsageCounter.smt2");
const solve = (input: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:30"], {
		input,
		encoding: "utf8",
	}).trim();
strictEqual(solve(model), `unsat${"\nsat".repeat(16)}`);
for (const [from, to] of [
	["(ite launch runningMonth batchMonth)", "runningMonth"],
	["(and success (= targetMonth batchMonth))", "success"],
	["(+ credited sending)", "(+ credited pending)"],
	["(and request (not reading) (not busy))", "false"],
	["start (not reading)", "start true"],
	["request (not reading)", "request true"],
	["(not release)", "true"],
	["(+ stored pending)", "stored"],
	["(<= sum cap)", "(< sum cap)"],
	["adding valid", "adding true"],
	["(>= delta 0)", "true"],
	["(<= total cap)", "true"],
	["(not busy)", "true"],
	["launch pending", "launch 0"],
	["finish 0 sending", "finish 0 0"],
	["(- pending sending)", "0"],
	[
		"ite success (- pending sending) pending",
		"ite finish (- pending sending) pending",
	],
] as const)
	strictEqual(solve(model.replace(from, to)).split("\n")[0], "sat", from);
const expected = parse(`export function createUsageMeter(){
 const counts=new Map();
 const active=new Set();
 return {
 record(backendId,statements=1){
 const total=(counts.get(backendId)??0)+statements;
 if(!Number.isSafeInteger(statements)||statements<0||!Number.isSafeInteger(total))
 throw new PostgresDataError("FLEET_RECORD_INVALID","usage increment or total is outside the safe count range");
 counts.set(backendId,total);
 },
 pending(backendId){return counts.get(backendId)??0;},
 async readOperations(backend, layout, period) {
 const id = backend.id;
 if (active.has(id)) throw new PostgresDataError("FLEET_RECORD_INVALID", "usage measurement overlaps another operation");
 active.add(id);
 try {
 const counters = await readUsage(backend, layout, period);
 const used = (counters.find((entry) => entry.unit === "operations")?.used ?? 0) + (counts.get(id) ?? 0);
 if (!Number.isSafeInteger(used)) throw new PostgresDataError("FLEET_RECORD_INVALID", "combined usage exceeds the safe count range");
 return used;
 } finally {
 active.delete(id);
 }
 },
 async flush(backends,layout,nowMs){
 const period=billingPeriod(nowMs).id;
 await Promise.all(backends.map(async (backend)=>{
 const id=backend.id;
 const used=counts.get(id)??0;
 if(used===0||active.has(id))return;
 active.add(id);
 try{await addUsage(backend,layout,{period,unit:"operations",used,});}
 catch{return;}
 finally{active.delete(id);}
 counts.set(id,(counts.get(id)??0)-used);
 }));
 },
 };
}`);
const check = (source: string) => {
	const code = parse(source);
	const matches = code.statements.filter((s) =>
		s.getText().startsWith("export function createUsageMeter("),
	);
	strictEqual(matches.length, 1);
	const statement = matches[0];
	ok(statement);
	const fn = expected.statements[0];
	ok(fn);
	bind(fn, statement, new Map());
};
const source = read("../dist/fleet/usage.js");
check(source);
for (const [from, to] of [
	["statements < 0", "statements <= 0"],
	["Number.isSafeInteger(total)", "Number.isInteger(total)"],
	["active.has(id)", "false"],
	["used === 0 || active.has(id)", "used === 0"],
	["await readUsage", "readUsage"],
	["Number.isSafeInteger(used)", "Number.isInteger(used)"],
	["counts.get(id) ?? 0", "0"],
	['entry.unit === "operations"', "true"],
	["active.delete(id)", "active.add(id)"],
	["- used", "+ used"],
	["await addUsage", "addUsage"],
] as const) {
	ok(source.includes(from));
	throws(() => check(source.replace(from, to)));
}
console.log(
	"Per-backend pending usage and one outstanding write conserve all accepted statement counts",
);
function reconciliation(source: string) {
	const statements: ts.Statement[] = [];
	function visit(node: ts.Node) {
		if (ts.isStatement(node)) statements.push(node);
		ts.forEachChild(node, visit);
	}
	visit(parse(source));
	for (const expectedCall of [
		"const billingInstant = now();",
		"const period = billingPeriod(billingInstant);",
		"const meter = options.meter ?? createUsageMeter();",
		'usage.push({unit: "operations", used: await meter.readOperations(backend, layout, period.id),});',
		"await options.meter?.flush(backends.filter((backend) => observations.find((entry) => entry.name === backend.id)?.observation.health === Health.REACHABLE), layout, billingInstant);",
	]) {
		const pattern = parse(expectedCall).statements[0];
		ok(pattern);
		const prefix = expectedCall.split(/[=(]/u)[0];
		ok(prefix);
		const matches = statements.filter(
			(s) =>
				s.getText().startsWith(prefix) &&
				(!expectedCall.startsWith("usage.push") ||
					s.getText().includes('"operations"')),
		);
		strictEqual(matches.length, 1, expectedCall);
		const actual = matches[0];
		ok(actual);
		bind(pattern, actual, new Map());
	}
}
const fleet = read("../dist/fleet/reconcile.js");
reconciliation(fleet);
for (const [from, to] of [
	["billingPeriod(billingInstant)", "billingPeriod(now())"],
	["layout, billingInstant);", "layout, now());"],
	["options.meter ?? createUsageMeter()", "createUsageMeter()"],
	[
		"meter.readOperations(backend, layout, period.id)",
		"meter.pending(backend.id)",
	],
] as const) {
	ok(fleet.includes(from));
	throws(() => reconciliation(fleet.replace(from, to)));
}
const sql = read("../dist/fleet/sql.js");
const patterns = parse(`export async function addUsage(backend,layout,usage){
if(!Number.isSafeInteger(usage.used)||usage.used<0) throw new PostgresDataError("FLEET_RECORD_INVALID","usage must be a non-negative integer");
if(usage.used===0)return;
await backend.executor.query(\`INSERT INTO \${layout.usageTable} (period, unit, used, updated_at)
		VALUES ($1::text, $2::text, $3::bigint, clock_timestamp())
		ON CONFLICT (period, unit) DO UPDATE
		SET used = \${layout.usageTable}.used + EXCLUDED.used, updated_at = EXCLUDED.updated_at\`,[usage.period,usage.unit,usage.used]);
}
export async function readUsage(backend,layout,period){
const result=await backend.executor.query(\`SELECT period, unit, used::text AS used FROM \${layout.usageTable}
		WHERE period = $1::text ORDER BY unit\`, [period]);
return result.rows.map((row)=>({
period:column(row,"period"),
unit:parseUnit(column(row,"unit")),
used:parseCount(column(row,"used"),"used"),
}));
}
function parseUnit(value){
const unit=FLEET_USAGE_UNITS.find((candidate)=>candidate===value);
if(unit===undefined)throw new PostgresDataError("FLEET_RECORD_INVALID","usage row carries an unknown unit");
return unit;
}
export function parseCount(value, field) {
const parsed=/^\\d{1,16}$/u.test(value)?Number(value):Number.NaN;
if(!Number.isSafeInteger(parsed))throw new PostgresDataError("FLEET_RECORD_INVALID",\`\${field} is not a non-negative safe integer\`,{detail:{field}});
return parsed;
}
export function column(row,name){
const value=row[name];
if(value===undefined||value===null)throw new PostgresDataError("FLEET_RECORD_INVALID",\`column \${name} is missing from a fleet record\`,{detail:{column:name}});
return value;
}`);
function storage(usage: string, decoder: string) {
	for (const pattern of patterns.statements) {
		ok(ts.isFunctionDeclaration(pattern) && pattern.name);
		const name = pattern.name.text;
		const unit = parse(
			name === "parseCount" || name === "column" ? decoder : usage,
		);
		const candidates = unit.statements.filter(
			(s) => ts.isFunctionDeclaration(s) && s.name?.text === name,
		);
		strictEqual(candidates.length, 1, name);
		const fn = candidates[0];
		ok(fn);
		const declaration = parse(fn.getText()).statements[0];
		ok(declaration);
		bind(pattern, declaration, new Map());
	}
}
storage(source, sql);
for (const [from, to] of [
	["usage.period, usage.unit", "usage.unit, usage.period"],
	["+ EXCLUDED.used", "- EXCLUDED.used"],
	["WHERE period =", "WHERE period <>"],
	['column(row, "used")', 'column(row, "period")'],
	["candidate === value", "candidate !== value"],
] as const)
	throws(() => storage(source.replace(from, to), sql));
for (const [from, to] of [
	["{1,16}", "{1,15}"],
	["Number.isSafeInteger(parsed)", "Number.isInteger(parsed)"],
	["row[name]", "row.used"],
] as const)
	throws(() => storage(source, sql.replace(from, to)));
const precision = read("UsagePrecision.smt2");
strictEqual(solve(precision), "unsat\nsat\nsat\nsat\nsat");
for (const [from, to, witness] of [
	["fp.leq", "fp.lt", "cap"],
	["(encode cap)", "(encode (bvadd cap (_ bv1 54)))", "(bvadd cap (_ bv1 54))"],
	["(encode n)))))))", "(encode cap)))))))", "(_ bv0 54)"],
] as const) {
	const mutant = precision
		.slice(0, precision.indexOf("(check-sat-using"))
		.replace(from, to);
	strictEqual(
		solve(`${mutant}(assert (= n ${witness}))(check-sat)`),
		"sat",
		from,
	);
}
console.log(
	"Stored usage, billing period attribution and safe binary64 readback verified",
);
