import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import ts from "typescript";
import {
	arrow,
	events,
	frame,
	inactive,
	load,
	projection,
	reads,
	visit,
	writes,
} from "./domain-frames.mts";
import { verifyProviderKeys } from "./provider-keys.mts";
import { parse, read, replayExpression } from "./routing-syntax.mts";

await verifyProviderKeys(
	new URL(
		"../../../ci/gh-actions/dist/domain/GhRelayRouter.aggregate.js",
		import.meta.url,
	),
);
const implementation = await import(
	new URL(
		"../../../ci/gh-actions/dist/domain/GhRelayRouter.aggregate.js",
		import.meta.url,
	).href
);
const router = await load(
	"../../../ci/gh-actions/dist/domain",
	"GhRelayRouter",
);
const routerFields = ["orders", "retries"];
reads(router, routerFields);
deepStrictEqual(Object.keys(router.transitions), [
	"retrySequence",
	"machineEligibility",
]);
inactive(router.transitions.retrySequence, "RequestGhJobAutoRetry");
inactive(router.transitions.machineEligibility, "RouteGhJob");
for (const event of events(router, [
	"SyncGhMinutesUsage",
	"SyncGhProviderSpend",
	"RecordGhProviderMiss",
	"ClearGhProviderHealth",
	"RouteGhJob",
])) {
	frame(router.evolve[event], routerFields);
}

deepStrictEqual(Object.keys(router.invariants), [
	"uniqueOrders",
	"uniqueRetryJobs",
	"distinctDeliveries",
]);
deepStrictEqual(
	events(router, ["ConfigureGhRunnerOrder", "RequestGhJobAutoRetry"]),
	["GhRunnerOrderConfigured", "GhJobAutoRetryRecorded"],
);
const key = "repositoryKey(entry.repository)";
projection(
	router,
	implementation,
	"relay",
	"uniqueOrders",
	["orders"],
	`new Set(state.orders.map((entry)=>${key})).size===state.orders.length`,
);
replayExpression(
	arrow(router.evolve.GhRunnerOrderConfigured),
	`(state,event)=>{
 const key=repositoryKey(event.repository);
 const exists=state.orders.some((entry)=>${key}===key);
 const next={repository:event.repository,order:event.order};
 return {...state,orders:exists?state.orders.map((entry)=>${key}===key?next:entry):[...state.orders,next],};
}`,
);
projection(
	router,
	implementation,
	"relay",
	"uniqueRetryJobs",
	["retries"],
	"{const jobs=new Map();for(const entry of retries){const names=jobs.get(entry.runId);if(names===undefined){jobs.set(entry.runId,new Set([entry.jobName]));}else{if(names.has(entry.jobName))return false; names.add(entry.jobName);}}return true;}",
);
projection(
	router,
	implementation,
	"relay",
	"distinctDeliveries",
	["retries"],
	"state.retries.every((entry)=>new Set(entry.deliveryIds).size===entry.deliveryIds.length)",
);
const identity = (source: string) =>
	`entry.runId===${source}.runId&&entry.jobName===${source}.jobName`;
replayExpression(
	arrow(router.evolve.GhJobAutoRetryRecorded),
	`(state,event)=>{
 const existing=state.retries.find((entry)=>${identity("event")});
 if(existing===undefined){
 return {...state,retries:[...state.retries,{runId:event.runId,jobName:event.jobName,deliveryIds:[event.deliveryId],},],};
 }
 return {...state,retries:state.retries.map((entry)=>${identity("event")}?{...entry,deliveryIds:[...entry.deliveryIds,event.deliveryId],}:entry),};
}`,
);
replayExpression(
	arrow(router.decide.RequestGhJobAutoRetry),
	`(state,cmd)=>{
const order=orderFor(state,cmd.repository);
if(order===null){return new GhRetryDisabled({repository:cmd.repository});}
if(order.retry===null||!order.retry.enabled){return new GhRetryDisabled({repository:cmd.repository});}
const existing=state.retries.find((entry)=>${identity("cmd")});
if(existing?.deliveryIds.includes(cmd.deliveryId)){return [];}
const used=existing?.deliveryIds.length??0;
if(used>=order.retry.maxRetries){
return new GhRetryLimitReached({runId:cmd.runId,jobName:cmd.jobName,retriesUsed:NonNegativeCount.make(used),maxRetries:order.retry.maxRetries,});
}
return [new GhJobAutoRetryRecorded({
repository:cmd.repository,runId:cmd.runId,jobName:cmd.jobName,deliveryId:cmd.deliveryId,attemptNumber:used===0?1:2,
}),];
}`,
);
const route = arrow(router.decide.RouteGhJob);
const runsOn = await import(
	new URL("../../../ci/gh-actions/dist/domain/runs-on.js", import.meta.url).href
);
strictEqual(runsOn.isGhHostedProviderKey("machine"), false);
const machineGuards: string[] = [];
visit(route, (n) => {
	if (
		!ts.isNewExpression(n) ||
		n.expression.getText() !== "GhRouteDecisionRecorded"
	)
		return;
	const payload = n.arguments?.[0];
	ok(payload);
	const result = writes(payload);
	const outcome = result.get("outcome");
	if (outcome === '"failed"' || outcome === '"waiting"') return;
	strictEqual(outcome, '"routed"');
	const key = result.get("step");
	if (key === '"fleet"' || key === '"github"') return;
	const branch = n.parent.parent.parent.parent;
	ok(
		ts.isIfStatement(branch) &&
			ts.isBlock(branch.thenStatement) &&
			branch.thenStatement === n.parent.parent.parent,
	);
	if (key === "provider") {
		replayExpression(branch.expression, "isGhHostedProviderKey(step.key)");
		const declaration = branch.thenStatement.statements[0];
		ok(declaration && ts.isVariableStatement(declaration));
		strictEqual(declaration.getText(), "const provider = step.key;");
		return;
	}
	strictEqual(key, '"machine"');
	strictEqual(result.get("machineId"), "free.machineId");
	replayExpression(branch.expression, "free!==undefined");
	const block = branch.parent;
	ok(
		ts.isBlock(block) &&
			ts.isIfStatement(block.parent) &&
			ts.isForOfStatement(block.parent.parent.parent),
	);
	const [privacy, fork, , , , , free, loop] = block.statements;
	for (const [guard, condition] of [
		[privacy, "!cmd.context.isPrivate"],
		[fork, "cmd.context.isFork"],
	] as const) {
		ok(guard && ts.isIfStatement(guard) && ts.isBlock(guard.thenStatement));
		replayExpression(guard.expression, condition);
		machineGuards.push(guard.expression.getText());
		const end = guard.thenStatement.statements.at(-1);
		ok(end && ts.isContinueStatement(end) && !end.label);
	}
	strictEqual(free?.getText(), "let free;");
	ok(loop && ts.isForOfStatement(loop) && ts.isBlock(loop.statement));
	strictEqual(loop.initializer.getText(), "const machine");
	strictEqual(loop.expression.getText(), "cmd.machines");
	const [online, , access, , paused, available] = loop.statement.statements;
	ok(
		online &&
			ts.isIfStatement(online) &&
			ts.isBinaryExpression(online.expression) &&
			online.expression.operatorToken.kind === ts.SyntaxKind.BarBarToken,
	);
	replayExpression(online.expression.left, "!machine.online");
	for (const guard of [online, access, paused])
		ok(
			guard &&
				ts.isIfStatement(guard) &&
				ts.isContinueStatement(guard.thenStatement) &&
				!guard.thenStatement.label,
		);
	ok(
		access &&
			ts.isIfStatement(access) &&
			paused &&
			ts.isIfStatement(paused) &&
			available &&
			ts.isIfStatement(available),
	);
	replayExpression(
		access.expression,
		'!machine.ownerCanRead||(machine.sharing!=="anyone"&&machine.ownerId!==cmd.context.actorId)',
	);
	replayExpression(paused.expression, "machine.paused");
	replayExpression(available.expression, "machine.busy<machine.slots");
	ok(ts.isBlock(available.thenStatement));
	const assignment = available.thenStatement.statements[0];
	ok(assignment && ts.isExpressionStatement(assignment));
	replayExpression(assignment.expression, "free=machine");
	visit(block, (item) => {
		if (!ts.isIdentifier(item) || item.text !== "free") return;
		ok(
			item.parent.parent.parent === free ||
				item.parent === assignment.expression ||
				ts.isPropertyAccessExpression(item.parent) ||
				ts.isPrefixUnaryExpression(item.parent) ||
				item.parent === branch.expression,
			item.parent.getText(),
		);
	});
	machineGuards.push(
		online.expression.left.getText(),
		access.expression.getText(),
		paused.expression.getText(),
		available.expression.getText(),
	);
});
strictEqual(machineGuards.length, 6);
const [privateRepository, fork, offline, denied, paused, available] =
	machineGuards;
export const routeWitness = `
if(cmd.step==="machine"&&cmd.outcome==="routed"){
 if(${privateRepository}||${fork})return [];
 let found=false;
 for(const machine of cmd.machines){
 if(machine.machineId!==cmd.machineId)continue;
 if(${offline})continue;
 if(${denied})continue;
 if(${paused})continue;
 if(${available}){found=true;break;}
 }
 if(!found)return [];
}`;
replayExpression(
	arrow(router.transitions.machineEligibility),
	`({command,events})=>command._tag!=="RouteGhJob"||
events.every((event)=>event._tag!=="GhRouteDecisionRecorded"||event.step!=="machine"||event.outcome!=="routed"||
(command.context.isPrivate&&!command.context.isFork&&command.machines.some((machine)=>machine.machineId===event.machineId&&machine.online&&!machine.paused&&machine.ownerCanRead&&(machine.sharing==="anyone"||machine.ownerId===command.context.actorId)&&machine.busy<machine.slots)))`,
);
const source = parse(
	read("../../../ci/gh-actions/dist/domain/GhRelayRouter.aggregate.js"),
);
for (const [name, expression] of [
	["repositoryKey", "`${foldRepository(repository)}`"],
	["foldRepository", "repository.toLowerCase()"],
] as const) {
	const fn = source.statements.find(
		(s) => ts.isFunctionDeclaration(s) && s.name?.text === name,
	);
	ok(fn && ts.isFunctionDeclaration(fn) && fn.body);
	strictEqual(fn.parameters.length, 1);
	strictEqual(fn.parameters[0]?.getText(), "repository");
	const [result] = fn.body.statements;
	strictEqual(fn.body.statements.length, 1);
	ok(result && ts.isReturnStatement(result) && result.expression);
	replayExpression(result.expression, expression);
}
