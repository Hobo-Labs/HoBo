import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import type { Handler } from "./domain-frames.mts";
import { matcher, parse, read, translator } from "./routing-syntax.mts";

const source = parse(read("../dist/domain/ci/StationFleet.aggregate.js"));
const { match, capture } = matcher();
for (const pattern of parse(`
function isNonNegativeMicros(value){return (Number.isInteger(value)&&value>=0&&value<=Number.MAX_SAFE_INTEGER);}
function indexPayers(entries){
 const index=new Map();
 for(const entry of entries)if(!index.has(entry.payer))index.set(entry.payer,entry.exposureMicros);
 return index;
}
function toNonNegativeMicros(value){return NonNegativeMicros.make(Math.max(0,value));}
function toNonNegativeCount(value){return NonNegativeCount.make(Math.max(0,value));}
function updatePayerExposure(entries,payer,deltaMicros){
 const existing=entries.find((entry)=>entry.payer===payer);
 if(!existing){return [...entries.map((entry)=>({payer:entry.payer,exposureMicros:entry.exposureMicros,})),{payer,exposureMicros:toNonNegativeMicros(deltaMicros)},];}
 return entries.map((entry)=>entry.payer===payer?{payer:entry.payer,exposureMicros:toNonNegativeMicros($payer),}:{payer:entry.payer,exposureMicros:entry.exposureMicros});
}`).statements) {
	ok(ts.isFunctionDeclaration(pattern));
	const actual = source.statements.filter(
		(s) => ts.isFunctionDeclaration(s) && s.name?.text === pattern.name?.text,
	);
	strictEqual(actual.length, 1);
	ok(actual[0]);
	match(pattern, actual[0]);
}
function bind(pattern: string, fn: Handler | undefined) {
	const lhs = parse(`const f=${pattern};`).statements[0];
	const rhs = parse(`const f=${String(fn)};`).statements[0];
	ok(lhs && rhs);
	match(lhs, rhs);
}
export function checkAccounting(evolve: Readonly<Record<string, Handler>>) {
	bind(
		`(state,event)=>({
 ...state,nextSlotSeq:NonNegativeCount.make($seq),exposureMicros:NonNegativeMicros.make($added),
 payerExposure:updatePayerExposure(state.payerExposure,event.payer,$charge),
 pools:state.pools.map((pool)=>pool.poolId===event.poolId?{...pool,activeJobs:NonNegativeCount.make($inc),}:pool),
 reservations:[...state.reservations,{slotId:event.slotId,jobId:event.jobId,poolId:event.poolId,tier:event.tier,runnerLabel:event.runnerLabel,payer:event.payer,reservedMicros:event.reservedMicros,},],
 })`,
		evolve.BalancedSlotReserved,
	);
	bind(
		`(state,event)=>{
 const delta=$delta;
 return {...state,exposureMicros:toNonNegativeMicros($removed),
 payerExposure:updatePayerExposure(state.payerExposure,event.payer,$adjust),
 pools:state.pools.map((pool)=>pool.poolId===event.poolId?{...pool,activeJobs:toNonNegativeCount($dec)}:pool),
 reservations:state.reservations.filter((item)=>item.slotId!==event.slotId),};
 }`,
		evolve.BalancedSlotReleased,
	);
	bind("(state)=>state", evolve.BalancedSlotReleaseSkipped);
	const atoms = new Map(
		Object.entries({
			"state.nextSlotSeq": "seq",
			"state.exposureMicros": "total",
			"event.reservedMicros": "cost",
			"event.settledMicros": "settled",
			"pool.activeJobs": "active",
			"1": "1",
		}),
	);
	function term(name: string, extra: Record<string, string> = {}) {
		const node = capture.get(`$${name}`);
		ok(node, name);
		return translator(new Map([...atoms, ...Object.entries(extra)]))(node);
	}
	const adjust = term("adjust", { delta: term("delta") });
	const payer = (amount: string) =>
		term("payer", { "entry.exposureMicros": "balance", deltaMicros: amount });
	const charge = term("charge");
	const add = payer(charge);
	const release = payer(adjust);
	const total = term("removed", { delta: term("delta") });
	const variables = [
		"total",
		"seq",
		"priorSlot",
		"balance",
		"other",
		"held",
		"cost",
		"settled",
		"active",
		"ceiling",
	];
	const query = `(set-logic QF_LIA)
 ${variables.map((v) => `(declare-const ${v} Int)(assert (>= ${v} 0))`).join("\n")}
 (assert (= total (+ balance other)))
 (assert (>= balance held))
 (assert (<= priorSlot seq))
 (push)
 (check-sat)
 (assert (not (and
 (> ${term("seq")} priorSlot) (= ${term("seq")} (+ seq 1)) (= ${term("inc")} (+ active 1))
 (=> (<= (+ total cost) ceiling) (<= ${term("added")} ceiling))
 (= ${charge} cost) (= ${add} (+ balance cost))
 (= ${term("added")} (+ other ${add})) (>= ${add} (+ held cost)))))
 (check-sat)
 (pop)
 (assert (and (>= held cost) (> active 0)))
 (check-sat)
 (assert (not (and
 (= ${term("dec")} (- active 1)) (>= ${term("dec")} 0)
 (= ${release} (+ (- balance cost) settled))
 (>= ${release} (- held cost)) (= ${total} (+ other ${release})) (>= ${total} 0))))
 (check-sat)`;
	const result = execFileSync("z3", ["-in", "-T:10"], {
		input: query,
		encoding: "utf8",
	});
	deepStrictEqual(result.trim().split(/\s+/), ["sat", "unsat", "sat", "unsat"]);
	console.log(
		"Verified fleet reservation and settlement arithmetic for funded holds and matched pool and payer keys",
	);
}
