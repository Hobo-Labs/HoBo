import "./continuity.mts";
import "./fleet-inputs.mts";
import "./billing-month.mts";
import "./fleet-action.mts";
import "./fleet-duration.mts";
import "./fleet-forecast.mts";
import "./fleet-order.mts";
import "./meter-lookup.mts";
import "./move-parser.mts";
import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { bind, parse } from "../../calculator/model/bind.mts";
import { verifySimulation } from "../../routing/model/check-simulation.mts";

const read = (file: string) =>
	readFileSync(new URL(file, import.meta.url), "utf8");
const holes = new Map<string, ts.Node>();
bind(
	parse(`import { parseNetwork, route } from "@hobo/economics-routing";
import { netOfferMicros } from "./budget-target.js";
export { parseNetwork, pathsBetween, quoteNetwork, route, simulate, summarize, } from "@hobo/economics-routing";
function single(network) {
    const n = parseNetwork(network);
    if (n.demands.length !== 1)
        throw new RangeError("expected one service");
    for (const p of n.demands[0].paths)
        if (p.hops.at(-1) !== p.id)
            throw new RangeError("path must end at its named backend");
    return n;
}
export function selectNetworkTarget(network, offers) {
    const n = single(network), demand = n.demands[0];
    if (demand.writer)
        throw new RangeError("use a fenced fleet decision for writes");
    const prices = new Map();
    for (const path of demand.paths) {
        const offer = offers.get(path.id);
        if (!offer)
            throw new RangeError("missing backend offer");
        prices.set(path.id, {
            cost: String(netOfferMicros(offer)),
            healthy: offer.healthy,
        });
    }
    const priced = parseNetwork({
        ...n,
        resources: n.resources.map((r) => {
            const p = prices.get(r.id);
            return p
                ? { ...r, fixedMicros: p.cost, healthy: $healthy }
                : r;
        }),
    });
    const decision = route(priced);
    if ($omit)
        return { decision, selected: undefined, contingencies: undefined };
    const contingencies = decision.plan.scenarios.map((e) => {
        const path = e.routes[0]?.path;
        return {
            event: e.event,
            offer: $empty ? undefined : offers.get(path),
        };
    });
    return { decision, selected: contingencies[$primary]?.offer, contingencies };
}
export function admitFleetTransition(network, decision) {
    const n = single(network);
    const d = n.demands[0];
    if ($action)
        return false;
    if ($time ||
        $noTarget ||
        !decision.candidates.some((c) => $candidate))
        return false;
    const current = "writer" in decision ? decision.writer : decision.active;
    if ($current)
        return false;
    if ("writer" in decision) {
        if ($writer)
            return false;
 const loss=decision.lossWindowMs ?? 0; if($unsafeLoss)return false;
        const path = d.paths.find((p) => p.id === decision.target);
        if ($noPath ||
            $epoch ||
            $noLag ||
            $lag)
            return false;
    }
    else if (d.writer)
        return false;
    const result = route(n);
    return ($exact);
}
`),
	parse(read("../dist/network.js")),
	holes,
);
bind(
	parse(`import {collectUnique} from "@hobo/core/collect-unique";
export class BudgetRouterError extends Error {
    _tag = "BudgetRouterError";
    reason;
    constructor(input) {
        super(input.message);
        this.name = this._tag;
        this.reason = input.reason;
    }
}
export function selectBudgetTarget(input) {
    requireMicros(input.budgetCeilingMicros, "budgetCeilingMicros");
    const minSavings = input.minSavingsToSwitchMicros ?? 0;
    requireMicros(minSavings, "minSavingsToSwitchMicros");
    const offers = collectUnique(input.offers.map((offer) => ({
        offer,
        netCostMicros: netOfferMicros(offer),
    })), (entry) => entry.offer.target, (first, second) => first.offer === second.offer);
    if (offers.kind === "conflict")
        throw new TypeError("budget offers must declare each target once", {
            cause: offers.error,
        });
    const healthy = [...offers.entries.values()].filter((entry) => $live);
    const scored = healthy
        .filter((entry) => $eligible)
        .sort((left, right) => {
        if (left.netCostMicros !== right.netCostMicros) {
            return $order;
        }
        return ($tie);
    });
    const best = scored[0];
    if ($noOffers) {
        if ($noneLive) {
            throw new BudgetRouterError({
                reason: "no-healthy-offers",
                message: "No hosting offer is healthy",
            });
        }
        throw new BudgetRouterError({
            reason: "budget-exhausted",
            message: "Every healthy hosting offer exceeds the budget ceiling",
        });
    }
    const incumbent = input.incumbent !== undefined
        ? scored.find((entry) => $matches)
        : undefined;
    if (incumbent !== undefined &&
        incumbent.offer.target !== best.offer.target &&
        $retain) {
        return {
            selected: incumbent.offer,
            fallback: best.offer,
            netCostMicros: incumbent.netCostMicros,
            reason: "incumbent-held-hysteresis",
        };
    }
    const fallback = scored.find((entry) => $fallback);
    return {
        selected: best.offer,
        fallback: fallback?.offer,
        netCostMicros: best.netCostMicros,
        reason: best.offer.remainingCreditsMicros > 0
            ? "credits-preferred"
            : "lowest-cost-within-budget",
    };
}
function requireMicros(value, field) {
    if ($invalidMicros)
        throw new TypeError(\`\${field} must be a non-negative safe integer in micros\`);
}
export function netOfferMicros(offer) {
    if (offer.target === null ||
        typeof offer.target !== "object" ||
        Array.isArray(offer.target))
        throw new TypeError("budget offer requires its target object");
    requireMicros(offer.estimatedMonthlyCostMicros, "estimatedMonthlyCostMicros");
    requireMicros(offer.remainingCreditsMicros, "remainingCreditsMicros");
    return $net;
}
`),
	parse(read("../dist/budget-target.js")),
	holes,
);
const names = new Map(
	Object.entries({
		"r.healthy": "resource",
		"p.healthy": "provider",
		'decision.action !== "switch"': "(not switching)",
		'decision.action !== "failover"': "(not failover)",
		"Number.isSafeInteger(decision.decidedAtMs)": "safeTime",
		"decision.decidedAtMs": "at",
		"BigInt(decision.decidedAtMs)": "at",
		"1000n": "1000",
		"BigInt(n.now)": "tick",
		"0": "0",
		"Number.isSafeInteger(loss)": "safeLoss",
		"n.now": "tick",
		"c.backend === decision.target": "matching",
		"c.eligible === true": "eligible",
		'"writer" in decision': "fenced",
		'"lagMs" in c': "measuredLagPresent",
		"Number.isSafeInteger(decision.lossWindowMs)": "reportedLossSafe",
		"c.lagMs === decision.lossWindowMs": "(= measuredLag loss)",
		current: "present",
		"current !== d.incumbent": "(not incumbent)",
		"current === decision.target": "unchanged",
		"d.writer": "writer",
		"d.epoch !== decision.epoch":
			"(or (not epochPresent) (distinct epoch reported))",
		"decision.epoch": "reported",
		"decision.target": "targetPresent",
		path: "pathPresent",
		"path.lagMs === undefined": "(not lagPresent)",
		"path.epoch": "pathEpoch",
		"path.lagMs": "lag",
		loss: "loss",
		'result.status === "optimal"': "optimal",
		"result.plan.scenarios[0]?.routes[0]?.path === decision.target": "same",
		"offer.estimatedMonthlyCostMicros": "cost",
		"offer.remainingCreditsMicros": "credits",
		"entry.netCostMicros": "impl_net",
		"input.budgetCeilingMicros": "ceiling",
		"left.netCostMicros": "first",
		"right.netCostMicros": "second",
		"right.offer.remainingCreditsMicros": "rightCredit",
		"left.offer.remainingCreditsMicros": "leftCredit",
		"incumbent.netCostMicros": "first",
		"best.netCostMicros": "second",
		minSavings: "minimum",
		"1": "1",
	}),
);
const ops = new Map(
	Object.entries({
		"/": "div",
		"&&": "and",
		"||": "or",
		"!==": "distinct",
		"<=": "<=",
		"<": "<",
		"+": "+",
		"-": "-",
	}),
);
function emit(n: ts.Node): string {
	const atom = names.get(n.getText());
	if (atom) return atom;
	if (ts.isParenthesizedExpression(n)) return emit(n.expression);
	if (
		ts.isPrefixUnaryExpression(n) &&
		n.operator === ts.SyntaxKind.ExclamationToken
	)
		return `(not ${emit(n.operand)})`;
	if (ts.isCallExpression(n)) {
		const [zero, diff] = n.arguments;
		ok(
			n.expression.getText() === "Math.max" &&
				zero?.getText() === "0" &&
				diff &&
				n.arguments.length === 2,
		);
		const term = emit(diff);
		return `(ite (< ${term} 0) 0 ${term})`;
	}
	ok(ts.isBinaryExpression(n), n.getText());
	const op = ops.get(n.operatorToken.getText());
	ok(op);
	return `(${op} ${emit(n.left)} ${emit(n.right)})`;
}
const invalid = holes.get("$invalidMicros");
ok(invalid && ts.isBinaryExpression(invalid));
holes.delete("$invalidMicros");
function moneyTerm(node: ts.Node): string {
	if (ts.isPrefixUnaryExpression(node)) {
		strictEqual(node.operator, ts.SyntaxKind.ExclamationToken);
		return `(not ${moneyTerm(node.operand)})`;
	}
	if (ts.isCallExpression(node)) {
		strictEqual(node.getText(), "Number.isSafeInteger(value)");
		return "safe";
	}
	ok(ts.isBinaryExpression(node));
	if (node.operatorToken.kind === ts.SyntaxKind.LessThanToken) {
		strictEqual(node.left.getText(), "value");
		strictEqual(node.right.getText(), "0");
		return "negative";
	}
	const op = node.operatorToken.getText();
	ok(op === "||" || op === "&&");
	return `(${op === "||" ? "or" : "and"} ${moneyTerm(node.left)} ${moneyTerm(node.right)})`;
}
const moneyProof = read("MoneyAdmission.smt2").replace(
	"@reject",
	moneyTerm(invalid),
);
const fallback = holes.get("$fallback");
ok(fallback);
holes.delete("$fallback");
names.set("entry.offer.target", "(select targets cursor)");
names.set("best.offer.target", "head");
const primary = holes.get("$primary");
ok(primary && ts.isNumericLiteral(primary));
holes.delete("$primary");
const omit = holes.get("$omit"),
	empty = holes.get("$empty");
ok(omit && empty);
holes.delete("$omit");
holes.delete("$empty");
names.set('decision.status !== "optimal"', "(not optimal)");
names.set("path === undefined", "(= routeCount 0)");
const scanGuards = new Map<string, ts.Node>();
for (const key of ["live", "matches", "noOffers", "noneLive"]) {
	const node = holes.get(`$${key}`);
	ok(node);
	scanGuards.set(key, node);
	holes.delete(`$${key}`);
}
names.set("entry.offer.healthy", "(select health cursor)");
names.set("input.incumbent", "incumbent");
names.set("best === undefined", "(= next missing)");
names.set("healthy.length === 0", "(not anyLive)");
ops.set("===", "=");
const definitions = [...holes].reverse().map(([name, node]) => {
	const integer = ["$net", "$order", "$tie"].includes(name);
	const term =
		name === "$epoch"
			? `(or (not successorPresent) ${emit(node)})`
			: emit(node);
	const define = (v: string) =>
		`(define-fun impl_${name.slice(1)} () ${integer ? "Int" : "Bool"} ${v})`;
	return {
		actual: define(term),
		bad: define(`${(integer ? "(+ 1 " : "(not ") + term})`),
	};
});
const proof = read("Admission.smt2").replace(
	"; guards",
	definitions.map((d) => d.actual).join("\n"),
);
export const admissionContext = proof.split("(define-fun preferred")[0];
ok(admissionContext);
ok(admissionContext.includes("(define-fun admission"));
const run = (input: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:30"], {
		input,
		encoding: "utf8",
	}).trim();
strictEqual(run(moneyProof), "unsat\nsat\nsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(or (not safe) negative)", "(not safe)"],
	["(or (not safe) negative)", "negative"],
	["(or (not safe) negative)", "(and (not safe) negative)"],
	["(fp.lt x zero)", "(fp.leq x zero)"],
	["(fp.leq (fp.abs x) limit)", "(fp.lt (fp.abs x) limit)"],
	["(and integral ", "(and true "],
	["(bvule power (_ bv1075 11))", "(bvule power (_ bv1076 11))"],
	["(bvshl fraction places)", "fraction"],
] as const) {
	ok(moneyProof.includes(from));
	strictEqual(run(moneyProof.replace(from, to)).split("\n")[0], "sat", from);
}
console.log(
	"Compiled micro amount admission matches nonnegative 53-bit integers across all binary64 encodings",
);
strictEqual(run(proof), "sat\nunsat");
for (const { actual, bad } of definitions)
	strictEqual(run(proof.replace(actual, bad)), "sat\nsat", actual);
console.log("Fleet admission and budget comparison obligations passed");
const scan = `${admissionContext}\n${read("FleetScan.smt2")}`;
strictEqual(run(scan), "sat\nunsat\nsat\nsat\nunsat\nunsat\nsat\nsat");
for (const [from, to] of [
	["(or priorMatch impl_candidate)", "impl_candidate"],
	["(and measuredLagPresent reportedLossSafe)", "measuredLagPresent"],
	["(and measuredLagPresent reportedLossSafe)", "reportedLossSafe"],
	["(= measuredLag loss)", "true"],
	["(ite priorFound firstIndex index)", "index"],
	["(or priorFound hit)", "hit"],
	["(=> hit (not priorFound))", "true"],
] as const)
	strictEqual(run(scan.replace(from, to)).split("\n")[1], "sat", from);
const contextEnd = scan.indexOf("(assert (and (= matching");
ok(contextEnd > 0);
const admissionStart = admissionContext.indexOf("(define-fun admission");
ok(admissionStart > 0);
const allows = admissionContext
	.slice(admissionStart)
	.replace("admission ()", "allows ((matched Bool))")
	.replace("impl_candidate", "matched");
const indexed = read("FleetWitness.smt2");
const induction = indexed.indexOf("(define-fun selected");
ok(induction > 0);
export const fleetProjection = [
	"(declare-const chosenTarget Int)",
	indexed.slice(0, induction),
	read("FleetProjection.smt2"),
].join("\n");
const projection = [
	admissionContext.replace("QF_LIA", "QF_UFLIA"),
	fleetProjection,
].join("\n");
strictEqual(run(projection), "unsat\nsat\nsat\nsat");
for (const [from, to] of [
	[
		"(and witnessed (= (targetAt fleetPick) chosenTarget))",
		"(= (targetAt fleetPick) chosenTarget)",
	],
	["(eligibleAt fleetPick)", "(eligibleAt fleetProbe)"],
	["(measuredAt fleetPick)", "(measuredAt fleetProbe)"],
	["(lagAt fleetPick)", "(lagAt (+ fleetPick 1))"],
	["(earliest fleetSize witnessed fleetPick fleetProbe)", "true"],
] as const)
	strictEqual(run(projection.replace(from, to)).split("\n")[0], "sat", from);
const witness = [
	scan.slice(0, contextEnd).replace("QF_LIA", "QF_UFLIA"),
	allows,
	indexed,
].join("\n");
strictEqual(run(witness), "unsat\nunsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(ite priorMatch priorIndex index)", "index"],
	["(or priorMatch impl_candidate)", "priorMatch"],
	["(or priorMatch impl_candidate)", "impl_candidate"],
	["(= eligible (eligibleAt index))", "true"],
	["(= matching (= (targetAt index) chosenTarget))", "true"],
	["(= measuredLag (lagAt index))", "true"],
	["(= measuredLagPresent (measuredAt index))", "true"],
	["(allows candidateAfter)", "(allows impl_candidate)"],
] as const)
	strictEqual(run(witness.replace(from, to)).split("\n")[1], "sat", from);
console.log(
	"Fleet admission retains the first eligible target and its own failover evidence",
);
const budget = read("BudgetOrder.smt2").replace(
	/@(\w+)/g,
	(_, name: string) => {
		const node = holes.get(`$${name}`);
		ok(node, name);
		return emit(node);
	},
);
strictEqual(run(budget), "sat\nunsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(- rightCredit leftCredit)", "(- leftCredit rightCredit)"],
	["(- first second)", "(- second first)"],
	["(keep b a savings)", "(keep a b savings)"],
	["(ite retain b a)", "a"],
	["(<= impl_net ceiling)", "(< impl_net ceiling)"],
] as const)
	strictEqual(run(budget.replace(from, to)).split("\n")[1], "sat", from);
const core = JSON.parse(read("../node_modules/@hobo/core/package.json"));
strictEqual(
	core.exports["./collect-unique"].default,
	"./dist/collect-unique.js",
);
bind(
	parse(`
export class DuplicateKeyConflict extends Error {
 key; first; second;
 constructor(key,first,second){
 super($message);
 this.name="DuplicateKeyConflict";this.key=key;this.first=first;this.second=second;
 }
}
export function collectUnique(items,key,equivalent){
 const firstByKey=new Map();
 const duplicateKeys=new Set();
 for(const item of items){
 const itemKey=key(item);
 const recorded=firstByKey.get(itemKey);
 if(recorded===undefined){firstByKey.set(itemKey,[item]);continue;}
 const [first]=recorded;
 if(!equivalent(first,item))return {kind:"conflict",error:new DuplicateKeyConflict(itemKey,first,item),};
 duplicateKeys.add(itemKey);
 }
 const entries=new Map();
 for(const [itemKey,[item]] of firstByKey)entries.set(itemKey,item);
 return duplicateKeys.size===0?{kind:"ok",entries}:{kind:"identical-duplicate",entries,duplicateKeys:[...duplicateKeys],};
}`),
	parse(read("../node_modules/@hobo/core/dist/collect-unique.js")),
	new Map(),
);
const uniqueTargets = read("BudgetUnique.smt2");
strictEqual(
	run(uniqueTargets),
	"sat\nunsat" + "\nsat".repeat(4) + "\nunsat" + "\nsat".repeat(3),
);
for (const [from, to] of [
	["(store rows count target)", "(store rows (+ count 1) target)"],
	["(store rows count target)", "(store rows count probe)"],
	["(ite fresh (store rows count target) rows)", "(store rows 0 target)"],
] as const) {
	ok(uniqueTargets.includes(from));
	strictEqual(run(uniqueTargets.replace(from, to)).split("\n")[6], "sat", from);
}
for (const [from, to] of [
	["(not (= old offer))", "true"],
	[
		"(ite fresh (store first target offer) first)",
		"(store first target offer)",
	],
	["(store rankAt target count)", "(store rankAt target 0)"],
	["(+ count (ite fresh 1 0))", "(+ count 1)"],
] as const)
	strictEqual(run(uniqueTargets.replace(from, to)).split("\n")[1], "sat", from);
console.log(
	"Target conflicts stop before ranking and repeated handles retain the first offer and rank",
);
const scanBudget =
	budget.split("(declare-const a Int)")[0]?.replace("QF_LIA", "QF_AUFLIA") +
	"\n(declare-const limit Int)\n" +
	read("BudgetScan.smt2").replace(/@(\w+)/g, (_, key: string) => {
		const node = scanGuards.get(key);
		ok(node, key);
		return emit(node);
	});
strictEqual(run(scanBudget), "unsat" + "\nsat".repeat(5));
for (const [from, to] of [
	["(ite live witness cursor)", "cursor"],
	["(< score 0)", "(<= score 0)"],
	["(< score 0)", "(> score 0)"],
	["(and present (= (select targets cursor) incumbent))", "true"],
	["(and (select health cursor) (affordable", "(and true (affordable"],
	["(<= impl_net ceiling)", "(< impl_net ceiling)"],
	["(or live (select health cursor))", "(select health cursor)"],
	["(= next missing)", "(= next 0)"],
	["(not anyLive)", "anyLive"],
	["(- rightCredit leftCredit)", "(- leftCredit rightCredit)"],
] as const) {
	ok(scanBudget.includes(from), from);
	strictEqual(run(scanBudget.replace(from, to)).split("\n")[0], "sat", from);
}
console.log(
	"Stable budget scoring finds the first optimum and matching incumbent across arbitrary prefixes and distinguishes both empty outcomes",
);
const backup = read("BudgetFallback.smt2").replace("@fallback", emit(fallback));
strictEqual(run(backup), "unsat" + "\nsat".repeat(4));
for (const [from, to] of [
	["(distinct (select targets cursor) head)", "(= cursor 1)"],
	["(distinct (select targets cursor) head)", "false"],
	["(and (= found missing) hit)", "hit"],
	["(ite held 0 after)", "after"],
	["(different incumbentRank 0)", "true"],
	["(ite held incumbentRank 0)", "0"],
] as const) {
	ok(backup.includes(from), from);
	strictEqual(run(backup.replace(from, to)).split("\n")[0], "sat", from);
}
console.log(
	"Budget fallback is the first affordable healthy alternative to the selected target in stable score order",
);
const { baselineProjection } = verifySimulation();
const rows = baselineProjection.split("(check-sat)")[0];
const price = budget.match(/^\(define-fun net .*$/m)?.[0];
const health = holes.get("$healthy");
ok(rows && price && health);
ok(rows.includes("(not invalid)"));
const adapter =
	rows
		.replace(
			"(ite (< pick position) 1 0)",
			"(ite (and (= served 1) (< pick position)) 1 0)",
		)
		.replace("(not invalid)", "(=> baseline (not invalid))")
		.replace(
			"(declare-const required Bool)",
			"(declare-const baseline Bool)(declare-const required Bool)",
		) +
	price +
	"\n" +
	read("OfferProjection.smt2")
		.replace("@index", primary.text)
		.replace("@healthy", emit(health))
		.replace("@omit", emit(omit))
		.replace("@empty", emit(empty));
strictEqual(
	run(adapter),
	("unsat" + "\nsat".repeat(4) + "\n").repeat(2).trim(),
);
for (const [from, to] of [
	["(store prices pathKey", "(store prices watched"],
	["(quote pathKey)", "(quote picked)"],
	["(select ids position)", "(select ids 0)"],
	["(and resource provider)", "resource"],
	["(not (not optimal))", "true"],
	["(= routeCount 0)", "false"],
	["(select offers plannedPath)", "(select offers priorPath)"],
	["(=> baseline (not invalid))", "true"],
] as const) {
	ok(adapter.includes(from), from);
	strictEqual(run(adapter.replace(from, to)).split("\n")[0], "sat", from);
}

for (const [from, to] of [
	["(select report 0)", "(select report current)"],
	["(store reported current", "(store reported 0"],
	["(row (select events current) result)", "(row (select events 0) result)"],
	[
		"(row (select events current) result)",
		"(row (select events current) offered)",
	],
	["(ite publish (store reported", "(ite true (store reported"],
] as const) {
	ok(adapter.includes(from), from);
	strictEqual(run(adapter.replace(from, to)).split("\n")[5], "sat", from);
}
console.log(
	"Network offer pricing and projection preserve the selected handle across required and optional events",
);
