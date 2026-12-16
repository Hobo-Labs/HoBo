import { ok, throws } from "node:assert/strict";
import ts from "typescript";
import { capture, program, theorem } from "./placement-binding.mts";

const extract = capture(
	`function breakEven(baseline,candidate){
 let day=null;
 for(let i=1;i<=90;i++){
 if($loss)day=null;
 else day??=i;
 }
 return day;
}
export function comparePlacementCosts(request){
 const input=parsePlacementComparison(request);
 if(new Set(input.terms.map((t)=>t.id)).size!==input.terms.length)
 throw new RangeError("Duplicate price terms");
 if(input.terms.filter((t)=>t.choice==="stay").length!==1)
 throw new RangeError("Require exactly one incumbent");
 const results=input.terms.map((t)=>assess(input,t)).sort((a,b)=>(a.id<b.id?-1:a.id>b.id?1:0));
 const incumbent=results.find((r)=>r.choice==="stay");
 const complete=$complete;
 const ranked=complete?results.filter((r)=>$eligible).sort((a,b)=>$compare):[];
 const low=ranked[0]?.totals.day90;
 const model=modelCost(input);
 const recommendation=input.maxFirstMonthCost===undefined?undefined:recommend(input.maxFirstMonthCost,results);
 return {
 workload:input.workload,currency:input.currency,startDay:input.startDay,region:input.region,
 ...(model && {model}),...(recommendation && {recommendation}),
 lowestEstimated90DayIds:ranked.filter((r)=>$tie).map((r)=>r.id),
 options:results.map((r)=>{
 if(r.status!=="estimated")return r;
 const {projection,...view}=r;
 return {...view,serving:r.choice!=="pause",breakEvenByDay90:$report?breakEven(incumbent,r):null,};
 }),
 };
}`,
	program.statements.filter(
		(statement) =>
			ts.isFunctionDeclaration(statement) &&
			(statement.name?.text === "breakEven" ||
				statement.name?.text === "comparePlacementCosts"),
	),
);
const terms = new Map(
	Object.entries({
		"0": "0",
		"r.status": "status",
		"r.choice": "choice",
		"incumbent?.status": "baseline",
		'"estimated"': "2",
		'"unpriced"': "1",
		'"move"': "1",
		'"pause"': "2",
		"r.totals.day90": "candidate",
		low: "low",
		"amount(a.totals.day90)": "candidate",
		"amount(b.totals.day90)": "other",
		"candidate.projection(i).total": "candidate",
		"baseline.projection(i).total": "incumbent",
	}),
);
const operators = new Map(
	Object.entries({
		"===": "=",
		"!==": "distinct",
		"&&": "and",
		">": ">",
		">=": ">=",
	}),
);
let blocked = "";
function lift(node: ts.Node): string {
	const term = terms.get(node.getText());
	if (term) return term;
	if (
		ts.isPrefixUnaryExpression(node) &&
		node.operator === ts.SyntaxKind.ExclamationToken
	)
		return `(not ${lift(node.operand)})`;
	if (ts.isBinaryExpression(node)) {
		const op = operators.get(node.operatorToken.getText());
		ok(op);
		return `(${op} ${lift(node.left)} ${lift(node.right)})`;
	}
	ok(ts.isCallExpression(node) && !node.questionDotToken);
	if (node.expression.getText() === "results.some") {
		const predicate = node.arguments[0];
		ok(
			!blocked &&
				node.arguments.length === 1 &&
				predicate &&
				ts.isArrowFunction(predicate) &&
				predicate.parameters.length === 1 &&
				predicate.parameters[0]?.getText() === "r" &&
				!predicate.modifiers,
		);
		blocked = lift(predicate.body);
		return "unknown";
	}
	ok(node.expression.getText() === "compare" && node.arguments.length === 2);
	const [a, b] = node.arguments.map(lift);
	return `(ite (< ${a} ${b}) (- 1) (ite (> ${a} ${b}) 1 0))`;
}
const bindings = Object.fromEntries(
	["loss", "eligible", "complete", "compare", "tie", "report"].map((k) => [
		k,
		lift(extract(k)),
	]),
);
ok(blocked);
theorem("PlacementRanking", { ...bindings, blocked });
for (const [key, value] of [
	["loss", "(>= candidate incumbent)"],
	["eligible", "(= status 2)"],
	["tie", "false"],
	["tie", "(<= candidate low)"],
	["compare", "(ite (< candidate other) (- 1) 1)"],
	["compare", "(ite (< other candidate) (- 1) (ite (> other candidate) 1 0))"],
	["blocked", "(= status 1)"],
	["complete", "(= baseline 2)"],
	["eligible", "(and (= choice 1) (= status 2))"],
] as const) {
	throws(
		() => theorem("PlacementRanking", { ...bindings, blocked, [key]: value }),
		{ code: "ERR_ASSERTION" },
	);
}
