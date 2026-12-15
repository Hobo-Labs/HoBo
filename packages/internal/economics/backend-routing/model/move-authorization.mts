import { ok } from "node:assert/strict";
import { capture, solve, translate, tree } from "./move-binding.mts";

const gateway = capture(
	`
export function openApprovedGateway(path,options){
 const {ownerPublicKey,observe,clock,endpointFor}=options;
 if(!path||path===":memory:"||ownerPublicKey.type!=="public"||ownerPublicKey.asymmetricKeyType!=="ed25519")
 throw new Error("Require durable routing and a trusted Ed25519 owner");
 const initial={workload:parseMoveId(options.workload),revision:0,target:parseMoveId(options.initialTarget),targetDigest:parseMoveDigest(options.initialEndpointDigest),changedAtMs:parseMoveInt(options.initialSinceMs),gatewayDigest:routeEndpointDigest(options.publicUrl),};
 const db=openSqlite(path,{timeout:5000});
 try{
 if(!db.prepare("PRAGMA database_list").all().some((row)=>row.name==="main"&&row.file))throw new Error("Require a persistent journal");
 db.exec("CREATE TABLE IF NOT EXISTS approved_moves(workload TEXT NOT NULL,revision INTEGER NOT NULL,body BLOB NOT NULL,PRIMARY KEY(workload,revision)) STRICT");
 }catch(error){db.close();throw error;}
 function decode(row){
 if(!(row.body instanceof Uint8Array))throw new Error("Invalid approval record");
 const result=parseApprovedMove(toJson(ApprovedMoveSchema,fromBinary(ApprovedMoveSchema,row.body),{alwaysEmitImplicit:true,}));
 if($invalid)throw new Error("Invalid route history");
 return result;
 }
 function current(){
 const row=db.prepare("SELECT revision,body FROM approved_moves WHERE workload=? ORDER BY revision DESC LIMIT 1").get(initial.workload);
 return row?decode(row):initial;
 }
 function evaluate(route,intent){
 const snapshot=structuredClone(observe());
 const endpoints=new Map();
 function resolveOnce(id){
 const known=endpoints.get(id);
 if(known!==undefined)return known;
 const url=endpointFor(id);
 endpoints.set(id,url);
 return url;
 }
 const now=parseMoveInt(clock());
 const proposal=inspect(snapshot,now,route,intent,resolveOnce);
 return {now,proposal,confirm(expiresAtMs){
 const at=parseMoveInt(clock());
 if($late)throw new Error("Fresh authorized proposal required");
 return at;
 },};
 }
 return {
 review(intent="evaluate"){return evaluate(current(),intent).proposal;},
 resolve(){const route=current();const endpoint=endpointFor(route.target);
 if(routeEndpointDigest(endpoint)!==route.targetDigest)throw new Error("Endpoint identity changed");
 return new URL(endpoint).href;},
 history(){return db.prepare("SELECT revision,body FROM approved_moves WHERE workload=? ORDER BY revision").all(initial.workload).map(decode);},
 apply(approval,intent="evaluate"){
 db.exec("BEGIN IMMEDIATE");
 try{
 const route=current();
 const {now,proposal,confirm}=evaluate(route,intent);
 const {decisionDigest,expiresAtMs,signature}=approval;
 if($reject)throw new Error("Fresh authorized proposal required");
 const event=parseApprovedMove({...proposal.transition,changedAtMs:confirm(expiresAtMs),undoAction:"review-previous-target",expiresAtMs,signature,});
 const bytes=toBinary(ApprovedMoveSchema,create(ApprovedMoveSchema,event));
 db.prepare("INSERT INTO approved_moves(workload,revision,body) VALUES(?,?,?)").run(route.workload,event.revision,bytes);
 db.exec("COMMIT");
 return event;
 }catch(error){db.exec("ROLLBACK");throw error;}
 },
 close(){db.close();},
 };
}`,
	tree.statements.slice(10),
);
capture(
	`export function moveAuthorization(event,expiresAtMs){
return Buffer.from(JSON.stringify(["hobo.route-approval/v1",event.workload,event.gatewayDigest,event.revision,event.previous,event.previousDigest,event.target,event.targetDigest,event.cause,parseMoveDigest(event.decisionDigest),parseMoveInt(expiresAtMs),]));
}`,
	tree.statements.slice(8, 9),
);
const lift = translate({
	"result.workload": "work",
	"initial.workload": "initial",
	"result.gatewayDigest": "gateway",
	"initial.gatewayDigest": "configured",
	"result.revision": "stored",
	"row.revision": "key",
	"result.changedAtMs": "changed",
	"result.expiresAtMs": "deadline",
	'verify(null, moveAuthorization(result, result.expiresAtMs), ownerPublicKey, Buffer.from(result.signature, "hex"))':
		"authentic",
	"proposal.transition": "proposal",
	"proposal.decisionDigest": "digest",
	decisionDigest: "signed",
	now: "now",
	at: "at",
	expiresAtMs: "expiry",
	"/^[a-f0-9]{128}$/u.test(signature)": "hex",
	'verify(null, moveAuthorization(proposal.transition, expiresAtMs), ownerPublicKey, Buffer.from(signature, "hex"))':
		"owner",
	"inspect(snapshot, at, route, intent, resolveOnce).decisionDigest": "later",
});
const proof = `(set-logic QF_LIA)
${["work", "initial", "gateway", "configured", "stored", "key", "changed", "deadline", "digest", "signed", "now", "at", "expiry", "later", "version"].map((name) => `(declare-const ${name} Int)`).join("\n")}
${["authentic", "proposal", "hex", "owner", "commit"].map((name) => `(declare-const ${name} Bool)`).join("\n")}
(assert (and (<= 0 version 4294967295)(=> proposal (< version 4294967295))))
(define-fun authorized () Bool (not ${lift(gateway("reject"))}))
(define-fun timely () Bool (not ${lift(gateway("late"))}))
(define-fun accept () Bool (and authorized timely))
(define-fun replay () Bool (not ${lift(gateway("invalid"))}))
(define-fun publish () Bool (and accept commit))
(define-fun successor () Int (ite publish (+ 1 version) version))
(push)(assert (and publish replay (< now at) (= successor 4294967295)))(check-sat)(pop)
(push)(assert (and accept (not commit) (= successor version)))(check-sat)(pop)
(push)(assert (and publish (= now at) (distinct later signed)))(check-sat)(pop)
(assert (not (and
 (= replay (and (= initial work) (= gateway configured) (= key stored) (< changed deadline) authentic))
 ${lift.bounds()}
 (= authorized (and proposal owner hex (= digest signed) (< now expiry)))
 (= timely (and (<= now at) (< at expiry) (or (= now at) (= later digest))))
 (= accept (and proposal owner hex (= digest signed) (or (= now at) (= later signed)) (<= now at) (< at expiry)))
 (= (distinct successor version) publish)
 (<= version successor 4294967295)
 (=> (and publish (= changed at) (= deadline expiry) (= stored successor) (= key successor)
 (= initial work) (= gateway configured) (= authentic owner)) replay))))
(check-sat)`;
solve(proof, "sat\nsat\nsat\nunsat");
for (const term of [
	"(not owner)",
	"(not authentic)",
	"(distinct stored key)",
	"(distinct digest signed)",
	"(< at now)",
	"(>= at expiry)",
	"(>= now expiry)",
	"(distinct at now)",
	"(not hex)",
	"(not proposal)",
	"(distinct later digest)",
	"(>= changed deadline)",
]) {
	const mutant = proof.replace(term, "false");
	ok(mutant !== proof, term);
	solve(mutant.replace(/^\(push\).*$/gm, ""), "sat");
}
