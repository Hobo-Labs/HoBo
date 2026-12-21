import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import ts from "typescript";
import {
	arrow,
	events,
	inactive,
	load,
	returned,
	visit,
	writes,
} from "./domain-frames.mts";
import {
	matcher,
	parse,
	read,
	replayConstant,
	replayExpression,
} from "./routing-syntax.mts";

const stage = await load("../dist/domain/cd", "CdStage");
deepStrictEqual(Object.keys(stage.invariants), ["verifiedFreight"]);
deepStrictEqual(Object.keys(stage.transitions), [
	"verifyActiveRun",
	"completeActiveRun",
]);
replayExpression(
	arrow(stage.invariants.verifiedFreight),
	'(state)=>state._tag==="Unconfigured"||!state.currentVerified||(state.currentFreightDigest!==null&&state.lastVerifiedAtMs!==null)',
);
inactive(stage.transitions.verifyActiveRun, "MarkStageVerifying");
replayExpression(
	arrow(stage.transitions.completeActiveRun),
	`({before,after,command})=>command._tag!=="CompleteStagePromotion"||
(hasActiveRun(before)&&before.activeRunId===command.deliveryRunId&&after._tag!=="Unconfigured"&&after.currentFreightDigest===before.activeFreightDigest&&after.currentVerified&&after.lastVerifiedAtMs===command.qualifiedAtMs)`,
);
const freight = ["currentVerified", "currentFreightDigest", "lastVerifiedAtMs"];
function preserve(result: ts.Expression) {
	if (result.getText() === "state") return;
	const fields = writes(result);
	for (const key of freight) {
		if (!fields.has(key) && fields.has("...")) continue;
		strictEqual(fields.get(key), `state.${key}`);
	}
	if (fields.has("_tag"))
		ok(
			['"Idle"', '"Promoting"', '"Verifying"'].includes(
				fields.get("_tag") ?? "",
			),
		);
	else ok(fields.has("..."));
}
const completion = "StagePromotionCompleted";
const tail = events(stage, ["CompleteStagePromotion"]);
ok(tail.includes(completion));
const ordinary = events(stage, [
	"ConfigureCdStage",
	"RequestStagePromotion",
	"FailStagePromotion",
]);
ok(!ordinary.includes(completion) && !tail.includes("CdStageConfigured"));
for (const tag of new Set([...ordinary, ...tail])) {
	const expr = returned(stage.evolve[tag]);
	if (expr.getText() === "state") continue;
	ok(ts.isConditionalExpression(expr));
	if (tag === "CdStageConfigured") {
		replayExpression(expr.condition, 'state._tag==="Unconfigured"');
		const init = writes(expr.whenTrue);
		strictEqual(init.get("currentVerified"), "false");
		preserve(expr.whenFalse);
	} else if (tag === completion) {
		replayExpression(expr.condition, "hasActiveRun(state)");
		const done = writes(expr.whenTrue);
		strictEqual(done.get("_tag"), '"Idle"');
		strictEqual(done.get("currentVerified"), "true");
		strictEqual(done.get("currentFreightDigest"), "event.freightDigest");
		strictEqual(done.get("lastVerifiedAtMs"), "event.qualifiedAtMs");
		strictEqual(expr.whenFalse.getText(), "state");
	} else {
		replayExpression(
			expr.condition,
			tag === "StagePromotionQueued" || tag === "StagePromotionFailed"
				? "hasActiveRun(state)"
				: 'state._tag==="Unconfigured"',
		);
		if (expr.condition.getText().startsWith("state."))
			strictEqual(expr.whenTrue.getText(), "state");
		else strictEqual(expr.whenFalse.getText(), "state");
		preserve(expr.whenTrue);
		preserve(expr.whenFalse);
	}
}
const complete = arrow(stage.decide.CompleteStagePromotion);
ok(ts.isBlock(complete.body));
const statements = complete.body.statements;
const guard = statements[1];
ok(
	guard &&
		ts.isIfStatement(guard) &&
		ts.isBlock(guard.thenStatement) &&
		!guard.elseStatement,
);
replayExpression(
	guard.expression,
	"!hasActiveRun(state)||state.activeRunId!==cmd.deliveryRunId",
);
const rejection = guard.thenStatement.statements[0];
ok(
	rejection &&
		ts.isReturnStatement(rejection) &&
		rejection.expression &&
		ts.isNewExpression(rejection.expression),
);
strictEqual(rejection.expression.expression.getText(), "StageRunMismatch");
const fields = statements[2];
ok(fields && ts.isVariableStatement(fields));
const init = fields.declarationList.declarations[0];
ok(init?.initializer && init.name.getText() === "completedFields");
strictEqual(
	writes(init.initializer).get("freightDigest"),
	"state.activeFreightDigest",
);
strictEqual(writes(init.initializer).get("qualifiedAtMs"), "cmd.qualifiedAtMs");
const batch = statements[4];
ok(batch && ts.isVariableStatement(batch));
const first = batch.declarationList.declarations[0];
ok(first?.initializer && first.name.getText() === "events");
replayExpression(
	first.initializer,
	"[new StagePromotionCompleted(completedFields)]",
);
const last = statements.at(-1);
ok(
	last && ts.isReturnStatement(last) && last.expression?.getText() === "events",
);
visit(complete.body, (n) => {
	if (ts.isReturnStatement(n) && n !== last)
		ok(
			n.expression &&
				ts.isNewExpression(n.expression) &&
				["StageRunMismatch", "StageNotConfigured"].includes(
					n.expression.expression.getText(),
				),
		);
	if (ts.isIdentifier(n) && n.text === "completedFields" && n !== init.name) {
		ok(
			(ts.isNewExpression(n.parent) &&
				n.parent.expression.getText() === "StagePromotionCompleted" &&
				n.parent.parent === first.initializer) ||
				n.parent.getText() === "completedFields.originSlot",
			n.parent.getText(),
		);
	}
	if (
		ts.isIdentifier(n) &&
		n.text === "events" &&
		n !== first.name &&
		n !== last.expression
	) {
		const call = n.parent.parent;
		ok(
			n.parent.getText() === "events.push" &&
				ts.isCallExpression(call) &&
				call.arguments.length === 1,
		);
		const event = call.arguments[0];
		ok(event);
		if (ts.isNewExpression(event))
			ok(
				tail.includes(event.expression.getText()) &&
					event.expression.getText() !== completion,
			);
		else
			ok(
				ts.isCallExpression(event) &&
					event.expression.getText() === "buildPromotionStartEvent",
			);
	}
});
const source = parse(read("../dist/domain/cd/CdStage.aggregate.js"));
const { match, capture } = matcher();
for (const expected of parse(`
function defaultSlotConfigFrom(config){
return {
slotId: DEFAULT_ORIGIN_SLOT,warehouseId:config.warehouseId,upstreamStages:config.upstreamStages,
availabilityStrategy:config.availabilityStrategy,quorumCount:config.quorumCount,
requiredSoakMs:config.requiredSoakMs,autoPromotion:config.autoPromotion,
};
}
export function effectiveOriginSlots(config){
if(config.originSlots!==undefined&&config.originSlots.length>0){return config.originSlots;}
return [defaultSlotConfigFrom(config)];
}
function syncSlotsForConfig(config,existing){
const byId=new Map();
for(const slot of existing){byId.set(slot.slotId,slot);}
return effectiveOriginSlots(config).map((slotConfig)=>syncSlotForConfig(slotConfig,byId.get(slotConfig.slotId)));
}`).statements) {
	ok(ts.isFunctionDeclaration(expected));
	const fn = source.statements.find(
		(s) => ts.isFunctionDeclaration(s) && s.name?.text === expected.name?.text,
	);
	ok(fn);
	match(expected, fn);
}
strictEqual(capture.size, 0);
const configured = returned(stage.evolve.CdStageConfigured);
ok(ts.isConditionalExpression(configured));
for (const [result, previous] of [
	[configured.whenTrue, "[]"],
	[configured.whenFalse, "state.slots"],
] as const) {
	const fields = writes(result);
	strictEqual(fields.get("config"), "event.config");
	strictEqual(
		fields.get("slots"),
		`syncSlotsForConfig(event.config, ${previous})`,
	);
}
const active = source.statements
	.flatMap((s) =>
		ts.isVariableStatement(s) ? [...s.declarationList.declarations] : [],
	)
	.find((d) => d.name.getText() === "hasActiveRun");
ok(active);
replayConstant(active, 'CdStageState.isAnyOf(["Promoting","Verifying"])');
const start = source.statements.find(
	(s) =>
		ts.isFunctionDeclaration(s) && s.name?.text === "buildPromotionStartEvent",
);
ok(start && ts.isFunctionDeclaration(start) && start.body);
let starts = 0;
visit(start.body, (n) => {
	if (!ts.isReturnStatement(n)) return;
	ok(n.expression);
	replayExpression(n.expression, "new StagePromotionStarted(fields)");
	starts++;
});
strictEqual(starts, 1);
