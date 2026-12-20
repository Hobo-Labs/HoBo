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
		"ite (or success failure) (- pending sending) pending",
	],
] as const)
	strictEqual(solve(model.replace(from, to)).split("\n")[0], "sat", from);
const retry = read("UsageRetry.smt2");
const prefix = model.slice(0, model.indexOf("(push)"));
ok(prefix.includes("(define-fun recorded "));
const ddl = read("../dist/fleet/control.js");
const createCursor = `await session.query(\`CREATE TABLE IF NOT EXISTS \${layout.usageTable}_cursors (
			meter uuid PRIMARY KEY,
			revision numeric NOT NULL CHECK (revision > 0)
		)\`);`;
function verifyUsageTableTransaction(source: string, transaction: string) {
	const setup = parse(`import { FLEET_LOCK_CLASS } from "./layout.js";
import { inTransaction, quoteIdentifier } from "./sql.js";
export async function ensureFleetControlTables(backend, layout) {
    await inTransaction(backend.executor, "BEGIN", async (session) => {
        await session.query("SELECT pg_advisory_xact_lock($1::int, hashtext($2))::text AS locked", [FLEET_LOCK_CLASS, \`\${layout.controlPrefix}ddl\`]);
        await session.query(\`CREATE TABLE IF NOT EXISTS \${layout.assignmentTable} (
			epoch bigint PRIMARY KEY CHECK (epoch >= 1),
			active text,
			sealed boolean NOT NULL,
			target text,
			reason text NOT NULL,
			loss_window_ms bigint CHECK (loss_window_ms >= 0),
			decided_at timestamptz NOT NULL,
			decided_by text NOT NULL,
			members text[],
			CHECK (sealed = (target IS NOT NULL)),
			CHECK (NOT sealed OR target IS DISTINCT FROM active)
		)\`);
        await session.query(\`ALTER TABLE \${layout.assignmentTable} ADD COLUMN IF NOT EXISTS members text[]\`);
        const constraints = await session.query(\`SELECT conname::text AS name, pg_get_constraintdef(oid)::text AS definition
			FROM pg_constraint WHERE conrelid = to_regclass($1) AND contype = 'c'\`, [layout.assignmentTable]);
        const old = constraints.rows.filter((row) => row.definition === "CHECK ((target IS DISTINCT FROM active))");
        if (old.length > 0) {
            const replacement = \`\${layout.controlPrefix}assignment_target_guard\`;
            const existing = constraints.rows.find((row) => row.name === replacement);
            if (existing &&
                existing.definition !==
                    "CHECK (((NOT sealed) OR (target IS DISTINCT FROM active)))")
                throw new Error("fleet assignment constraint name is already in use");
            if (!existing)
                await session.query(\`ALTER TABLE \${layout.assignmentTable} ADD CONSTRAINT \${quoteIdentifier(replacement)} CHECK (NOT sealed OR target IS DISTINCT FROM active)\`);
            for (const row of old) {
                if (!row.name)
                    throw new Error("fleet assignment constraint has no name");
                await session.query(\`ALTER TABLE \${layout.assignmentTable} DROP CONSTRAINT \${quoteIdentifier(row.name)}\`);
            }
        }
        await session.query(\`CREATE TABLE IF NOT EXISTS \${layout.watermarkTable} (
			singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
			source text NOT NULL,
			source_epoch bigint NOT NULL CHECK (source_epoch >= 1),
			snapshot_at timestamptz NOT NULL,
			tables jsonb NOT NULL,
			row_count bigint NOT NULL CHECK (row_count >= 0),
			byte_count bigint NOT NULL CHECK (byte_count >= 0),
			digest text NOT NULL,
			replicated_at timestamptz NOT NULL
		)\`);
  await session.query(\`CREATE TABLE IF NOT EXISTS \${layout.usageTable} (
			period text NOT NULL,
			unit text NOT NULL,
			used bigint NOT NULL CHECK (used >= 0),
			updated_at timestamptz NOT NULL,
			PRIMARY KEY (period, unit)
		)\`);
  ${createCursor}
 });
}`);

	const declarations = parse(source).statements.map((node) => node.getText());
	bind(setup, parse(declarations.join("\n")), new Map());
	const wrapper =
		parse(`export async function inTransaction(executor,begin,run){
 return executor.session(async(session)=>{
  await session.query(begin);
  try {
   const result = await run(session);
   await session.query("COMMIT");
   return result;
  } catch(error) {
   try {await session.query("ROLLBACK");} catch {}
   throw error;
  }
 });
}`).statements[0];
	const matches = parse(transaction).statements.filter(
		(node) =>
			ts.isFunctionDeclaration(node) && node.name?.text === "inTransaction",
	);
	strictEqual(matches.length, 1);
	const actual = matches[0];
	ok(wrapper && actual);
	const fn = parse(actual.getText()).statements[0];
	ok(fn);
	bind(wrapper, fn, new Map());
}
const transaction = read("../dist/fleet/sql.js");
verifyUsageTableTransaction(ddl, transaction);
for (const [from, to] of [
	[createCursor, "if(false) " + createCursor],
	[createCursor, "return; " + createCursor],
	["PRIMARY KEY (period, unit)", "PRIMARY KEY (period)"],
	["await inTransaction", "void inTransaction"],
	['await session.query("COMMIT")', 'void session.query("COMMIT")'],
	["await run(session)", "run(session)"],
	["throw error;", "return;"],
] as const)
	throws(
		() =>
			verifyUsageTableTransaction(
				ddl.replace(from, to),
				transaction.replace(from, to),
			),
		from,
	);
const claim = `WITH claimed AS (
				INSERT INTO \${layout.usageTable}_cursors AS cursor_row (meter, revision)
				VALUES ($4::uuid, $5::numeric)
				ON CONFLICT (meter) DO UPDATE SET revision = EXCLUDED.revision
				WHERE cursor_row.revision < EXCLUDED.revision
				RETURNING 1
			)
			INSERT INTO \${layout.usageTable} (period, unit, used, updated_at)
			SELECT $1::text, $2::text, $3::bigint, clock_timestamp() FROM claimed
			ON CONFLICT (period, unit) DO UPDATE
			SET used = \${layout.usageTable}.used + EXCLUDED.used, updated_at = EXCLUDED.updated_at`;
function retryProof(sql: string) {
	const operator = sql.match(
		/WHERE cursor_row\.revision (<=|<) EXCLUDED\.revision/u,
	)?.[1];
	ok(operator);
	strictEqual(
		sql.replace("revision <= EXCLUDED", "revision < EXCLUDED"),
		claim,
	);
	const fresh = `(${operator} cursor packet)`;
	return {
		retry: prefix + retry.replace("@fresh", fresh),
		streams: read("UsageStreams.smt2").replace("@fresh", fresh),
	};
}
const expected = parse(`export function createUsageMeter(){
 const counts=new Map();
 const active=new Set();
 const streams=new Map();
 async function settle(backend,layout){
 const id=backend.id;
 const stream=streams.get(id);
 const batch=stream?.batch;
 if(!stream||!batch)return;
 if(batch.table!==layout.usageTable)throw new PostgresDataError("FLEET_RECORD_INVALID","pending usage belongs to another table");
 const revision=stream.acknowledged+1n;
 await backend.executor.query($claim,[batch.period,"operations",batch.used,stream.key,String(revision)]);
 counts.set(id,(counts.get(id)??0)-batch.used);
 stream.acknowledged=revision;
 delete stream.batch;
 }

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
 await settle(backend,layout);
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
 try{
 const stream=streams.get(id)??{key:randomUUID(),acknowledged:0n,};
 stream.batch??={period,used,table:layout.usageTable};
 streams.set(id,stream);
 await settle(backend,layout);
 }
 catch{return;}
 finally{active.delete(id);}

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
	const captures = new Map<string, ts.Node>();
	bind(fn, statement, captures);
	const sql = captures.get("$claim");
	ok(sql && ts.isTemplateExpression(sql));
	strictEqual(
		code.statements[0]?.getText(),
		'import { randomUUID } from "node:crypto";',
	);
	return retryProof(sql.getText().slice(1, -1));
};
const source = read("../dist/fleet/usage.js");
const { retry: replay, streams } = check(source);
strictEqual(solve(streams), "sat\nunsat\nsat\nsat");
for (const [from, to] of [
	["(store m s r)", "(store m 0 r)"],
	["(store u period", "(store u s"],
	["(< cursor packet)", "(<= cursor packet)"],
	["(+ (select u period) n)", "n"],
] as const) {
	ok(streams.includes(from));
	strictEqual(solve(streams.replace(from, to)).split("\n")[1], "sat", from);
}
console.log(
	"Independent usage stream revisions commute for shared or distinct months",
);
strictEqual(solve(replay), "sat\nunsat" + "\nsat".repeat(7));
strictEqual(
	solve(
		check(source.replace("revision < EXCLUDED", "revision <= EXCLUDED")).retry,
	).split("\n")[1],
	"sat",
);
for (const [from, to] of [
	[
		"(define-fun finish () Bool success)",
		"(define-fun finish () Bool (or success failure))",
	],
	["(ite launch runningMonth batchMonth)", "runningMonth"],
	["(or success delayed", "(or success false"],
	["(+ durable sending)", "(+ durable pending)"],
	["(ite success (+ ack 1) ack)", "(+ ack 1)"],
	["(ite applied packet cursor)", "cursor"],
	["(and applied (= targetMonth batchMonth))", "applied"],
	["(and request (not reading) (not busy))", "(and request (not reading))"],
] as const) {
	ok(replay.includes(from));
	strictEqual(solve(replay.replace(from, to)).split("\n")[1], "sat", from);
}
console.log(
	"Lost acknowledgements, stale writes and month changes preserve one durable credit per usage batch",
);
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
	["- batch.used", "+ batch.used"],
	["await settle", "settle"],
	["stream.batch ??=", "stream.batch ="],
	["FROM claimed", ""],
	["String(revision)", "String(batch.used)"],
	["stream.acknowledged = revision", "stream.acknowledged = 0n"],
	["batch.period,", "period,"],
] as const) {
	ok(source.includes(from));
	throws(() => check(source.replace(from, to)));
}
console.log(
	"Per-backend pending usage and one outstanding write conserve all accepted statement counts",
);
const timing = read("UsageDecision.smt2");
strictEqual(solve(timing), "unsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(not safe)", "false"],
	["(< decision sample)", "(< decision opening)"],
	["(>= decision closing)", "(> decision closing)"],
	["(< decision sample)", "(<= decision sample)"],
] as const)
	strictEqual(solve(timing.replace(from, to)).split("\n")[0], "sat", from);
function reconciliation(source: string) {
	const candidates = parse(source).statements.filter(
		(node) =>
			ts.isFunctionDeclaration(node) && node.name?.text === "reconcileFleet",
	);
	strictEqual(candidates.length, 1);
	const entry = candidates[0];
	ok(entry && ts.isFunctionDeclaration(entry) && entry.body);
	const statements = entry.body.statements;
	let previous = -1;
	for (const expectedCall of [
		"const billingInstant = now();",
		"const period = billingPeriod(billingInstant);",
		"const meter = options.meter ?? createUsageMeter();",
		`const observeAll = async () => {
        const writer = byId(writerAt.active);
        const probes = new Map(await Promise.all(backends.map(async (backend) => [
            backend.id,
            backend === writer
                ? await probeWriter(backend, options)
                : await probe(backend, now),
        ])));
        const healthy = (backend) => probes.get(backend.id)?.health === Health.REACHABLE;
        if (writer !== undefined && healthy(writer) && !writerAt.sealed)
            for (const backend of backends) {
                if (backend === writer || !healthy(backend))
                    continue;
                copied.set(backend.id, await copy(writerAt, writer, backend));
            }
        const seen = await Promise.all(backends.map(async (backend) => {
            const probed = probes.get(backend.id);
            const usage = [];
            let lagMs;
            let everCopied = false;
            if (healthy(backend))
                try {
                    usage.push({
                        unit: "operations",
                        used: await meter.readOperations(backend, layout, period.id),
                    });
                    usage.push({
                        unit: "storage-bytes",
                        used: await measureStorageBytes(backend),
                    });
                    if (backend !== writer) {
                        const watermark = await readWatermark(backend, layout);
                        everCopied = watermark !== undefined;
                        lagMs =
                            watermark === undefined
                                ? undefined
                                : standbyLagMs(watermark, now());
                    }
                }
                catch {
                    usage.length = 0;
                }
            const result = copied.get(backend.id);
            return [
                backend.id,
                postgresObservation({
                    health: probed?.health ?? Health.UNKNOWN,
                    probeLatencyMs: probed?.latencyMs,
                    failingForMs: probed?.failingForMs ?? 0,
                    ready: backend === writer ||
                        (result === undefined
                            ? everCopied
                            : result.refusal !== "schema-mismatch"),
                    lagMs: backend === writer ? 0 : lagMs,
                    usage,
                }),
            ];
        }));
        return new Map(seen);
    };`,
		`const loop = createOneActiveFleet({
          fleet, registry, register,
          async observe(member){
           observed ??= observeAll();
           const name = memberNameIn(member, fleetId);
           return (await observed).get(name ?? "") ?? unknownObservation();
          },
          async chooseAction(input) {
           if (!Number.isSafeInteger(input.nowMs) || input.nowMs < billingInstant || input.nowMs >= period.endsAtMs)
            return { action: "hold", reasons: ["stale-billing-period"] };
           decision = decideFleet({
            assignment: input.assignment, observations: input.observations,
            models: options.models, policy: options.policy, period,
            checkBudget: options.checkBudget, nowMs: input.nowMs,
           });
           options.log({kind: "decision",decision});
           return actionOf(decision);
          },
          async scheduleActivation(epoch){sealedEpoch = epoch;},
          decidedBy: options.decidedBy, sealWaitMs: options.leaseMs + options.graceMs,
          viewTtlMs: 0, refusedTtlMs: 0, now,
          log: (event, fields) => options.log({kind: "log", event, fields}),
        });`,
		"const tick = await loop.tick();",
		"await options.meter?.flush(backends.filter((backend) => observations.find((entry) => entry.name === backend.id)?.observation.health === Health.REACHABLE), layout, billingInstant);",
	]) {
		const pattern = parse(expectedCall).statements[0];
		ok(pattern);
		const prefix = expectedCall.split(/[=(]/u)[0];
		ok(prefix);
		const matches = statements.filter((node) =>
			node.getText().startsWith(prefix),
		);
		strictEqual(matches.length, 1, expectedCall);
		const actual = matches[0];
		ok(actual);
		const index = statements.indexOf(actual);
		ok(index > previous);
		previous = index;
		bind(pattern, actual, new Map());
	}
}
const fleet = read("../dist/fleet/reconcile.js");
reconciliation(fleet);
for (const [from, to] of [
	["usage.length = 0;", "usage.length = 1;"],
	["await options.meter?.flush", "if(false) await options.meter?.flush"],
	["await meter.readOperations", "0 + await meter.readOperations"],
	["input.nowMs >= period.endsAtMs", "input.nowMs > period.endsAtMs"],
	["input.nowMs < billingInstant", "false"],
	["nowMs: input.nowMs,", "nowMs: now(),"],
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
const sql = transaction;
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
