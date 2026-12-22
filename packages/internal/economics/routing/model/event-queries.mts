import { ok, strictEqual, throws } from "node:assert/strict";
import ts from "typescript";
import { bind, parse, read } from "./syntax.mts";
export const eventQueries = [
	"const guard=[];",
	"const active=indexRows(n.resources,(r)=>r.id,()=>[]);",
	"const baseline=new Map();",
	"const events=n.events.map((event,k)=>{",
	'const serve=event.required?"true":`(= ${variable(2)} 1)`;',
	"const available=(r)=>r.healthy&&!event.failed?.some((f)=>r.domains.includes(f));",
	"const selections=n.demands.flatMap((d)=>{",
	"const choice=variable(d.paths.length);",
	"if(!k)baseline.set(d.id,choice);",
	"const paths=d.paths.map((path,i)=>{",
	"const selected=and([serve,`(= ${choice} ${i})`]);",
	"const members=n.resources.filter((r)=>path.voters?.includes(r.id));",
	"const hops=path.hops.map((id)=>{const r=n.resources.find((r)=>r.id===id);ok(r);return r;});",
	"for(const r of [...members,...hops])active.get(r.id)?.push(selected);",
	"const recovery=BigInt(event.detectionMs)+hops.reduce((v,r)=>v+BigInt(r.recoveryMs),0n);",
	"const incumbent=d.paths.find((x)=>x.id===d.incumbent);",
	"const held=(!k||d.writer)&&incumbent&&(d.lockedUntil??0)>n.now&&n.resources.filter((r)=>incumbent.hops.includes(r.id)).every(available);",
	"if(hops.some((r)=>!available(r))||[...hops,...members].some((r)=>!n.regions.includes(r.region))||",
	"members.filter(available).length<(d.quorum??0)||recovery>n.rtoMs||(held&&d.incumbent!==path.id)||",
	"(d.writer&&(!path.fenced||path.lagMs===undefined||path.lagMs>n.rpoMs||(path.epoch??0)<=(d.epoch??0))))",
	"guard.push(`(not ${selected})`);",
	"const changed=k?`(distinct ${choice} ${baseline.get(d.id)})`:String(!!d.incumbent&&d.incumbent!==path.id);",
	"return {selected,demand:d.id,path:path.id,recovery,hops,units:d.units,limit:d.maxLatencyMs,",
	"move:when(and([selected,changed]),d.movementMicros??0),};",
	"});",
	"return paths;",
	"});",
	"const load=indexRows(n.resources,(r)=>r.id,(r)=>{",
	"const amount=define(sum(selections.map((s)=>when(s.selected,String(BigInt(s.units)*BigInt(s.hops.filter((h)=>h===r).length))))));",
	"guard.push(`(<= ${amount} ${(BigInt(r.capacity)*BigInt(event.capacityBps??10000))/10000n})`);",
	"return amount;",
	"});",
	"const delays=selections.map((s)=>{",
	"const latency=define(when(s.selected,`(* ${event.latencyBps??10000} ${sum(s.hops.map((h)=>`(+ ${h.latencyMs} (* ${h.queueMsPerUnit??0} ${load.get(h.id)}))`))})`));",
	"guard.push(`(<= ${latency} ${BigInt(s.limit)*10000n})`);return latency;",
	"});",
	"return {serve,selections,weight:event.probabilityBps,loss:when(`(not ${serve})`,event.probabilityBps),",
	'delay:delays.reduce((a,b)=>`(max2 ${a} ${b})`,"0"),',
	"usage:sum([...selections.map((s)=>s.move),...n.resources.map((r)=>`(* ${r.unitMicros} ${load.get(r.id)})`),]),};",
	"});",
];
export function verifyEvents(run: (input: string) => string) {
	verifyRows(run);
	const proof = read("EventQueries.smt2");
	strictEqual(run(proof), "unsat" + "\nsat".repeat(4));
	for (const [from, to] of [
		["(or (not secondary) writer)", "writer"],
		["(<= epoch old)", "(< epoch old)"],
		["(= lag (- 1))", "false"],
		["(> repair rto)", "(>= repair rto)"],
		["(distinct pick baseline)", "true"],
		["(>= incumbent 0)", "true"],
		["(div capacityProduct 10000)", "(div capacityProduct 9999)"],
		["(ite (not serve) weight 0)", "weight"],
		["(ite chosen latency 0)", "latency"],
	] as const) {
		ok(proof.includes(from));
		strictEqual(run(proof.replace(from, to)).split("\n")[0], "sat", from);
	}
}
function verifyRows(run: (input: string) => string) {
	const code = ts.transpileModule(read("index-rows.mts"), {
		compilerOptions: {
			target: ts.ScriptTarget.ESNext,
			module: ts.ModuleKind.ESNext,
		},
	}).outputText;
	const expected = parse(`import { strictEqual } from "node:assert/strict";
export function indexRows(rows,id,value) {
 const index=new Map();
 for(const [position,row] of rows.entries()){
   const key=id(row);
   strictEqual(index.has(key),false,$diagnostic);
   index.set(key,value(row,position));
 }
 return index;
}`);
	const validate = (source: string) => bind(expected, parse(source), new Map());
	validate(code);
	for (const [from, to] of [
		["index.has(key)", "false"],
		["value(row, position)", "value(row, 0)"],
	] as const)
		throws(() => validate(code.replace(from, to)), { name: "AssertionError" });
	const proof = read("ResourceRows.smt2");
	strictEqual(run(proof), "sat\nunsat\nsat\nsat\nsat");
	for (const [from, to] of [
		["(store indices key pos)", "(store indices probe pos)"],
		["(ite seen values", "(ite false values"],
		["(select projected pos)", "(select projected 0)"],
		["(distinct (select indices key) (- 1))", "false"],
	] as const)
		strictEqual(run(proof.replace(from, to)).split("\n")[1], "sat", from);
}
