import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import ts from "typescript";
import {
	parse,
	read,
	replayConstant,
	replayExpression,
} from "./routing-syntax.mts";
import "./relay-frames.mts";
import "./stage-frames.mts";
import {
	arrow,
	events,
	frame,
	inactive,
	load,
	projection,
	reads,
	visit,
} from "./domain-frames.mts";
import { checkAccounting } from "./fleet-accounting.mts";

const implementation = await import(
	new URL("../dist/domain/ci/StationFleet.aggregate.js", import.meta.url).href
);
const fleet = await load("../dist/domain/ci", "StationFleet");
deepStrictEqual(events(fleet, ["ReserveBalancedSlot", "ReleaseBalancedSlot"]), [
	"BalancedSlotReserved",
	"BalancedSlotReleased",
	"BalancedSlotReleaseSkipped",
]);
replayExpression(
	arrow(fleet.decide.ReleaseBalancedSlot),
	`(state,cmd)=>{
const reservation=state.reservations.find((item)=>item.slotId===cmd.slotId);
if(!reservation){return [new BalancedSlotReleaseSkipped({slotId:cmd.slotId,reason:NonEmptyReason.make("slot-not-active"),}),];}
return [new BalancedSlotReleased({slotId:reservation.slotId,jobId:reservation.jobId,poolId:reservation.poolId,payer:reservation.payer,reservedMicros:reservation.reservedMicros,settledMicros:cmd.settledMicros,}),];
}`,
);
replayExpression(
	arrow(fleet.transitions.reservationWithinBudget),
	`({after,command})=>command._tag!=="ReserveBalancedSlot"||
(after.reservations.some((item)=>item.jobId===command.jobId)&&(after.ceilingMicros===null||after.exposureMicros<=after.ceilingMicros))`,
);
const reserve = arrow(fleet.decide.ReserveBalancedSlot);
ok(ts.isBlock(reserve.body));
const [lookup, duplicate, , , chosen, , payers, loop] = reserve.body.statements;
strictEqual(chosen?.getText(), "let chosen;");
strictEqual(payers?.getText(), "let payers;");
ok(lookup && ts.isVariableStatement(lookup));
const found = lookup.declarationList.declarations[0];
ok(found?.initializer && found.name.getText() === "duplicate");
replayExpression(
	found.initializer,
	"state.reservations.find((item)=>item.jobId===cmd.jobId)",
);
ok(
	duplicate &&
		ts.isIfStatement(duplicate) &&
		duplicate.expression.getText() === "duplicate" &&
		ts.isBlock(duplicate.thenStatement),
);
const refused = duplicate.thenStatement.statements[0];
ok(refused && ts.isReturnStatement(refused) && refused.expression);
replayExpression(
	refused.expression,
	"new DuplicateJobReservation({jobId:cmd.jobId,existingSlotId:duplicate.slotId,})",
);
ok(loop && ts.isForOfStatement(loop) && ts.isBlock(loop.statement));
strictEqual(loop.initializer.getText(), "const pool");
strictEqual(loop.expression.getText(), "state.pools");
const steps = loop.statement.statements;
const guard = steps.find(
	(s) =>
		ts.isIfStatement(s) &&
		s.expression.getText().startsWith("state.ceilingMicros"),
);
ok(guard && ts.isIfStatement(guard) && ts.isBlock(guard.thenStatement));
replayExpression(
	guard.expression,
	"state.ceilingMicros!==null&&state.exposureMicros+costMicros>state.ceilingMicros",
);
const product = steps[steps.indexOf(guard) - 2];
ok(product && ts.isVariableStatement(product));
const cost = product.declarationList.declarations[0];
ok(cost?.initializer && cost.name.getText() === "costMicros");
replayExpression(
	cost.initializer,
	"cmd.requirements.minutes*pool.costPerMinuteMicros",
);
const validCost = steps[steps.indexOf(guard) - 1];
ok(
	validCost &&
		ts.isIfStatement(validCost) &&
		ts.isBlock(validCost.thenStatement),
);
replayExpression(validCost.expression, "!isNonNegativeMicros(costMicros)");
const refusal = validCost.thenStatement.statements[0];
ok(refusal && ts.isReturnStatement(refusal) && refusal.expression);
replayExpression(
	refusal.expression,
	"new NoEligibleRunnerPool({reasons:[NonEmptyReason.make(`${pool.poolId}:cost-overflow`)],})",
);
export const budgetGuard = guard.expression.getText();
const skip = guard.thenStatement.statements.at(-1);
ok(skip && ts.isContinueStatement(skip) && !skip.label);
const candidate = steps.at(-2);
const select = steps.at(-1);
ok(candidate && steps.indexOf(guard) < steps.indexOf(candidate));
strictEqual(candidate.getText(), "const candidate = { pool, costMicros };");
ok(select && ts.isIfStatement(select) && ts.isBlock(select.thenStatement));
const set = select.thenStatement.statements[0];
ok(set && ts.isExpressionStatement(set));
replayExpression(set.expression, "chosen=candidate");
const accept = reserve.body.statements.at(-1);
ok(accept && ts.isReturnStatement(accept) && accept.expression);
replayExpression(
	accept.expression,
	`[new BalancedSlotReserved({slotId,jobId:cmd.jobId,poolId:chosen.pool.poolId,tier:chosen.pool.tier,runnerLabel:chosen.pool.runnerLabel,payer:chosen.pool.payer,reservedMicros:chosen.costMicros,}),]`,
);
visit(reserve.body, (n) => {
	if (ts.isReturnStatement(n) && n !== accept)
		ok(
			n.expression &&
				ts.isNewExpression(n.expression) &&
				[
					"DuplicateJobReservation",
					"BudgetCeilingExceeded",
					"NoEligibleRunnerPool",
				].includes(n.expression.expression.getText()),
		);
	if (
		ts.isIdentifier(n) &&
		n.text === "chosen" &&
		ts.isBinaryExpression(n.parent) &&
		n.parent.left === n
	)
		ok(
			n.parent === set.expression ||
				n.parent.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken,
		);
});
const balances = ["exposureMicros", "payerExposure", "reservations", "pools"];
const id = reserve.body.statements.at(-2);
ok(id && ts.isVariableStatement(id));
const slot = id.declarationList.declarations[0];
ok(slot?.name.getText() === "slotId" && slot.initializer);
replayExpression(
	slot.initializer,
	"SlotId.make(`slot-${state.nextSlotSeq + 1}-${chosen.pool.poolId}`)",
);
ok("reservations" in fleet.initial && "nextSlotSeq" in fleet.initial);
deepStrictEqual(fleet.initial.reservations, []);
strictEqual(fleet.initial.nextSlotSeq, 0);
for (const [name, list, item, key] of [
	["uniqueSlots", "reservations", "item", "slotId"],
	["uniqueJobs", "reservations", "item", "jobId"],
	["uniquePayers", "payerExposure", "entry", "payer"],
	["uniquePools", "pools", "pool", "poolId"],
] as const) {
	projection(
		fleet,
		implementation,
		"station",
		name,
		[list],
		`new Set(state.${list}.map((${item})=>${item}.${key})).size===state.${list}.length`,
	);
}
projection(
	fleet,
	implementation,
	"station",
	"payerBalance",
	["exposureMicros", "payerExposure"],
	"state.exposureMicros===state.payerExposure.reduce((sum,entry)=>sum+entry.exposureMicros,0)",
);
projection(
	fleet,
	implementation,
	"station",
	"fundedReservations",
	["payerExposure", "reservations"],
	`{
 const available=new Map();
 for(const entry of state.payerExposure)available.set(entry.payer,entry.exposureMicros);
 for(const item of state.reservations){
 const balance=available.get(item.payer);
 if(balance===undefined||balance<item.reservedMicros)return false;
 available.set(item.payer,balance-item.reservedMicros);
 }
 return true;
}`,
);
projection(
	fleet,
	implementation,
	"station",
	"poolOccupancy",
	["reservations", "pools"],
	`{
 const active=new Map();
 for(const item of state.reservations)active.set(item.poolId,(active.get(item.poolId)??0)+1);
 return (state.pools.every((pool)=>pool.activeJobs===(active.get(pool.poolId)??0))&&state.pools.reduce((sum,pool)=>sum+pool.activeJobs,0)===state.reservations.length);
}`,
);
reads(fleet, balances);
deepStrictEqual(Object.keys(fleet.transitions), [
	"slotSequence",
	"reservationWithinBudget",
]);
inactive(fleet.transitions.reservationWithinBudget, "ReserveBalancedSlot");
replayExpression(
	arrow(fleet.transitions.slotSequence),
	'({before,command,after})=>after.nextSlotSeq===before.nextSlotSeq+(command._tag==="ReserveBalancedSlot"?1:0)',
);
for (const event of events(fleet, ["ConfigureStationBudget"]))
	frame(fleet.evolve[event], [...balances, "nextSlotSeq"]);
deepStrictEqual(events(fleet, ["RegisterRunnerPool", "SetRunnerPoolHealth"]), [
	"RunnerPoolRegistered",
	"RunnerPoolHealthChanged",
]);
replayExpression(
	arrow(fleet.evolve.RunnerPoolHealthChanged),
	`(state,event)=>({
 ...state,pools:state.pools.map((pool)=>pool.poolId===event.poolId?{...pool,health:event.health,enabled:event.enabled}:pool),
})`,
);
replayExpression(
	arrow(fleet.evolve.RunnerPoolRegistered),
	`(state,event)=>{
 const existing=state.pools.find((pool)=>pool.poolId===event.spec.poolId);
 const nextEntry={...event.spec,activeJobs:existing?.activeJobs??ZERO_COUNT,health:existing?.health??"healthy",enabled:existing?.enabled??true,};
 const pools=existing?state.pools.map((pool)=>pool.poolId===event.spec.poolId?nextEntry:pool):[...state.pools,nextEntry];
 return {...state,pools};
}`,
);

const source = parse(read("../dist/domain/ci/StationFleet.aggregate.js"));
const zero = source.statements
	.flatMap((s) =>
		ts.isVariableStatement(s) ? [...s.declarationList.declarations] : [],
	)
	.find((d) => d.name.getText() === "ZERO_COUNT");
ok(zero);
replayConstant(zero, "NonNegativeCount.make(0)");
checkAccounting(fleet.evolve);
console.log("Verified reducer frames for router, fleet and CD stage");
