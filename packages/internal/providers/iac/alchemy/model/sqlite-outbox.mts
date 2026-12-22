import { ok, strictEqual, throws } from "node:assert/strict";
import { solveSmt } from "@hobo/model-check/smt";
import ts from "typescript";
import { matcher, parse, read } from "./routing-syntax.mts";

const program = parse(`export function deliverKeepingStaged(deliver,delivery){
 return $delivery.pipe(Effect.as(true),Effect.catchCauseIf((cause)=>!Cause.hasInterruptsOnly(cause),(cause)=>Effect.logWarning($warning,cause).pipe(Effect.as(false))));
}
function outboxId(value) {
 const id=asNumber(value,"domain_outbox.id");
 if(!Number.isSafeInteger(id)||id<=0) throw new DomainPersistenceError("domain_outbox.id",0);
 return id;
}
export function createDomainOutbox(driver){
 const insertStmt=driver.prepare("INSERT INTO domain_outbox (model_name, delivery_json) VALUES (?, ?)");
 const deleteByIdsStmt=driver.prepare("DELETE FROM domain_outbox WHERE model_name = ? AND id = ?");
 const draining=new Set();
 const lastStmt=driver.prepare("SELECT id FROM domain_outbox WHERE model_name = ? ORDER BY id DESC LIMIT 1");
 const nextStmt=driver.prepare($query);
 const countStmt=driver.prepare("SELECT COUNT(*) AS n FROM domain_outbox WHERE model_name = ?");
 const decodeDelivery=(json)=>{
  const parsed=JSON.parse(json);
  if(parsed===null||!Object.hasOwn(parsed,"target")){throw new DomainPersistenceError("domain_outbox.delivery",0);}
  return parsed;
 };
 return {
 stageWithinTransaction(modelName,deliveries){
  const ids=[];
  for(const delivery of deliveries){
   const result=insertStmt.run(modelName,JSON.stringify(delivery));
   assertSqlitePersisted(result,"domain_outbox.insert");
   ids.push(outboxId(result.lastInsertRowid));
  }
  return ids;
 },
 dropStaged(modelName,ids){return Effect.sync(()=>{for(const id of ids){deleteByIdsStmt.run(modelName,id);}});},
 drainPending(modelName,deliver,inFlightIds=draining){
  return Effect.gen(function*(){
   const last=lastStmt.get(modelName);
   if(!last)return;
   const through=outboxId(last.id);
   let cursor=0;
   while(cursor<through){
    const row=nextStmt.get(modelName,cursor,through);
    if(!row)return;
    const id=outboxId(row.id);
    cursor=$advance;
    if(inFlightIds.has(id))continue;
    const delivery=decodeDelivery(asText(row.delivery_json,"delivery_json"));
    inFlightIds.add(id);
    yield* deliverKeepingStaged(deliver,delivery).pipe(Effect.tap((delivered)=>$drop?Effect.sync(()=>{deleteByIdsStmt.run(modelName,id);}):Effect.void),Effect.ensuring(Effect.sync(()=>{inFlightIds.delete(id);})));
   }
  });
 },
 count(modelName){const row=countStmt.get(modelName);if(row===undefined)return 0;return asNumber(row.n,"n");},
 };
}`);
function translate(source: string) {
	const code = parse(source);
	ok(
		"parseDiagnostics" in code &&
			Array.isArray(code.parseDiagnostics) &&
			!code.parseDiagnostics.length,
	);
	ok(
		source.includes(
			"CREATE TABLE IF NOT EXISTS domain_outbox (\n\tid INTEGER PRIMARY KEY AUTOINCREMENT,",
		),
	);
	const { match, capture } = matcher();
	for (const declaration of program.statements) {
		ok(ts.isFunctionDeclaration(declaration));
		const found: readonly ts.Statement[] = code.statements.filter(
			(node) =>
				ts.isFunctionDeclaration(node) &&
				node.name?.text === declaration.name?.text,
		);
		strictEqual(found.length, 1);
		const actual = found[0];
		ok(actual);
		match(declaration, actual);
	}
	const invocation = capture.get("$delivery")?.getText();
	const suspended = invocation === "Effect.suspend(() => deliver(delivery))";
	ok(suspended || invocation === "deliver(delivery)");
	const query = capture.get("$query");
	ok(query && ts.isStringLiteral(query));
	const bounds =
		/^SELECT id, delivery_json FROM domain_outbox WHERE model_name = \? AND id (>=?) \? AND id (<=?) \? ORDER BY id ASC LIMIT 1$/u.exec(
			query.text,
		);
	ok(bounds?.[1] && bounds[2]);
	const advance = capture.get("$advance")?.getText();
	const drop = capture.get("$drop")?.getText();
	ok(advance === "id" || advance === "cursor");
	ok(drop === "delivered" || drop === "!delivered");
	return read("OutboxCursor.smt2")
		.replace("@suspended", String(suspended))
		.replace("@lower", bounds[1])
		.replace("@upper", bounds[2])
		.replace("@advance", advance === "id" ? "row" : "cursor")
		.replace("@drop", drop === "delivered" ? "delivered" : "(not delivered)");
}
const source = read("../dist/host/sqlite/domain-platform-durable.js");
const solve = (input: string) =>
	solveSmt(25, {
		input,
		encoding: "utf8",
	}).trim();
strictEqual(solve(translate(source)), `sat\nunsat${"\nsat".repeat(6)}`);
for (const [from, to] of [
	["Effect.suspend(() => deliver(delivery))", "deliver(delivery)"],
	["id > ?", "id >= ?"],
	["id <= ?", "id < ?"],
	["cursor = id;", "cursor = cursor;"],
	["(delivered) => delivered", "(delivered) => !delivered"],
] as const) {
	ok(source.includes(from));
	strictEqual(
		solve(translate(source.replace(from, to))).split("\n")[1],
		"sat",
		from,
	);
}
for (const [from, to] of [
	["!Cause.hasInterruptsOnly(cause)", "Cause.hasInterruptsOnly(cause)"],
	["ORDER BY id ASC", "ORDER BY id DESC"],
	["inFlightIds.has(id)", "false"],
	["deleteByIdsStmt.run(modelName, id);", "deleteByIdsStmt.run(modelName, 0);"],
	["inFlightIds.delete(id)", "inFlightIds.add(id)"],
	["Effect.as(false)", "Effect.as(true)"],
	["id <= 0", "id < 0"],
	["cursor < through", "false"],
] as const) {
	ok(source.includes(from));
	throws(() => translate(source.replaceAll(from, to)));
}
console.log(
	"SQLite replay advances through every eligible staged ID without deleting failed deliveries or chasing new rows",
);
