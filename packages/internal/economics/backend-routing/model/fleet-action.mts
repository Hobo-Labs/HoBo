import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { bind, parse } from "@hobo/economics-calculator/model/bind";
import ts from "typescript";

const read = (path: string) =>
	readFileSync(new URL(path, import.meta.url), "utf8");
const solve = (input: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:30"], {
		input,
		encoding: "utf8",
	}).trim();
const pattern = `export function routeFleetByBudget(input) {
    const { assignment, marks, nowMs } = input;
    const members = input.members.map((member) => memberName(member));
    const base = {
        epoch: assignment.epoch,
        active: assignment.active,
        decidedAtMs: nowMs,
    };
    const hold = (reasons) => ({
        ...base,
        action: "hold",
        target: undefined,
        reasons,
        candidates: [],
    });
    if (assignment.sealed)
        return hold(["switch-in-flight"]);
    if (assignment.active === undefined)
        return hold(["no-writer"]);
    const activeSeen = input.observations.find((entry) => entry.name === assignment.active);
    if (activeSeen === undefined)
        return hold(["writer-not-observed"]);
    const order = (backend) => {
        const index = members.indexOf(backend);
        return index < 0 ? Number.MAX_SAFE_INTEGER : index;
    };
    const failing = activeSeen.observation.health !== Health.REACHABLE;
    const health = eligibleForActive(input.observations, {
        mode: failing ? "failover" : "switch",
        recoveryPointMs: undefined,
    });
    const evaluate = (backend, active) => {
        const index = input.observations.findIndex((entry) => entry.name === backend);
        const verdict = index < 0 ? undefined : health[index];
        const projection = project(input, backend);
        const reasons = [];
        if (verdict === undefined)
            reasons.push("not-observed");
        else
            reasons.push(...verdict.reasons);
        reasons.push(...projection.unknowns);
        const known = projection.unknowns.length === 0;
        const mark = $mark;
        const fraction = projection.fraction ?? 0;
        const hardStop = $hard;
        const nearStop = $near;
        const tooDear = $expensive;
        if (nearStop)
            reasons.push(\`\${projection.fractionUnit ?? "allowance"} projected \${percent(fraction)}\`);
        if (tooDear)
            reasons.push("over-budget-cap");
        const reachable = verdict?.eligible === true;
        return {
            candidate: {
                backend,
                tier: projection.tier,
                eligible: $eligible,
                projectedFraction: $show ? projection.fraction : undefined,
                projectedCostMicros: projection.costMicros,
                reasons,
            },
            known,
            failoverTarget: $fallback,
            rank: [
                projection.tier === undefined ? 3 : TIER_RANK[projection.tier],
                projection.costMicros ?? Number.MAX_SAFE_INTEGER,
                order(backend),
            ],
        };
    };
    const better = (left, right) => left[0] - right[0] || left[1] - right[1] || left[2] - right[2] || 0;
    const current = evaluate(assignment.active, true);
    const others = members
        .filter((backend) => backend !== assignment.active)
        .map((backend) => evaluate(backend, false))
        .sort((left, right) => Number(right.candidate.eligible) - Number(left.candidate.eligible) ||
        better(left.rank, right.rank) ||
        (left.candidate.backend < right.candidate.backend
            ? -1
            : left.candidate.backend > right.candidate.backend
                ? 1
                : 0));
    const candidates = [
        current.candidate,
        ...others.map((entry) => entry.candidate),
    ];
    const route = (action, target, reasons) => ({ ...base, action, target, reasons, candidates });
    if (failing) {
        const cause = \`writer-\${healthReason(activeSeen)}\`;
        if (!failingLongerThan(activeSeen.observation, marks.failoverAfterMs))
            return route("hold", undefined, [cause, "awaiting-failover-threshold"]);
        const target = others.find((entry) => entry.candidate.eligible) ??
            others.find((entry) => entry.failoverTarget);
        return target === undefined
            ? route("hold", undefined, [cause, "no-reachable-standby"])
            : route("failover", target.candidate.backend, [cause]);
    }
    const best = others.find((entry) => entry.candidate.eligible);
    const knownActive = current.known;
    if ($forced) {
        const signals = current.candidate.reasons.filter((reason) => reason.includes("projected") || reason === "over-budget-cap");
        return best === undefined
            ? route("keep", undefined, [...signals, "no-feasible-standby"])
            : route("switch", best.candidate.backend, signals);
    }
    if ($preferred) {
        const reason = \`preferred-\${best.candidate.tier ?? "unknown"}\`;
        if ($early)
            return route("keep", undefined, [reason, "minimum-dwell-not-reached"]);
        return route("switch", best.candidate.backend, [reason]);
    }
    return route("keep", undefined, ["writer-healthy"]);
}`;
const holes = new Map<string, ts.Node>();
const tree = parse(read("../dist/routing.js"));
const found = tree.statements.filter(
	(s) => ts.isFunctionDeclaration(s) && s.name?.text === "routeFleetByBudget",
);
const fn = found[0];
ok(found.length === 1 && fn);
bind(parse(pattern), parse(fn.getText()), holes);
const ranks = tree.statements.filter(
	(s) =>
		ts.isVariableStatement(s) &&
		s.declarationList.declarations.some(
			(d) => d.name.getText() === "TIER_RANK",
		),
);
const rank = ranks[0];
ok(ranks.length === 1 && rank);
bind(
	parse("const TIER_RANK={free:0,prepaid:1,payg:2,};"),
	parse(rank.getText()),
	holes,
);
const atoms = new Map(
	Object.entries({
		active: "active",
		"marks.switchAt": "high",
		"marks.switchBackBelow": "low",
		known: "known",
		reachable: "reachable",
		fraction: "share",
		"Number.isFinite(projection.fraction)": "finiteField",
		mark: "mark",
		"1": "1",
		"projection.costMicros === undefined": "overflow",
		"projection.costMicros": "wire",
		"projection.capMicros": "cap",
		nearStop: "near",
		tooDear: "expensive",
		hardStop: "hard",
		knownActive: "known",
		"current.candidate.eligible": "admitted",
		"best !== undefined": "best",
		"best.rank[0]": "other",
		"current.rank[0]": "tier",
		"best.rank[1]": "rival",
		"current.rank[1]": "price",
		nowMs: "now",
		"assignment.decidedAtMs": "previous",
		"marks.minDwellMs": "dwell",
	}),
);
const ops = new Map(
	Object.entries({
		"&&": "and",
		"||": "or",
		">=": ">=",
		"<": "<",
		">": ">",
		"===": "=",
		"-": "-",
	}),
);
function emit(node: ts.Node): string {
	const atom = atoms.get(node.getText());
	if (atom) return atom;
	if (ts.isParenthesizedExpression(node)) return emit(node.expression);
	if (ts.isConditionalExpression(node))
		return `(ite ${emit(node.condition)} ${emit(node.whenTrue)} ${emit(node.whenFalse)})`;
	if (
		ts.isPrefixUnaryExpression(node) &&
		node.operator === ts.SyntaxKind.ExclamationToken
	)
		return `(not ${emit(node.operand)})`;
	ok(ts.isBinaryExpression(node), node.getText());
	const op = ops.get(node.operatorToken.getText());
	ok(op, node.getText());
	return `(${op} ${emit(node.left)} ${emit(node.right)})`;
}
const proof = read("FleetAction.smt2").replace(/@(\w+)/g, (_, key: string) => {
	const term = holes.get("$" + key);
	ok(term, key);
	holes.delete("$" + key);
	return emit(term);
});
strictEqual(holes.size, 0);
strictEqual(
	solve(proof),
	"unsat\nsat\nsat\nsat\nsat\nsat\nunsat\nsat\nsat\nsat\nsat\nsat",
);
for (const [from, to, index] of [
	["() Bool finiteField)", "() Bool known)", 0],
	["() Bool finiteField)", "() Bool (and finiteField (not empty)))", 0],
	["(ite active high low)", "high", 0],
	["(>= share 1)", "(> share 1)", 0],
	["(>= share mark)", "(> share mark)", 0],
	["(> wire cap)", "(>= wire cap)", 0],
	["(or overflow", "(or false", 0],
	["(and reachable known)", "reachable", 0],
	["(not hard)", "true", 0],
	["(and known (not admitted))", "(not admitted)", 6],
	["(< other tier)", "(<= other tier)", 6],
	["(< rival price)", "(<= rival price)", 6],
	["(< (- now previous) dwell)", "(<= (- now previous) dwell)", 6],
	["(or best backup)", "best", 6],
	["(ite sealed hold", "(ite sealed keep", 6],
] as const) {
	ok(proof.includes(from), from);
	strictEqual(solve(proof.replace(from, to)).split("\n")[index], "sat", from);
}
console.log(
	"Compiled fleet eligibility, hysteresis, emergency fallback and dwell transitions match the action partition",
);
const writerPattern = `export function decideFleet(input) {
    const { assignment, policy, nowMs } = input;
    const base = {
        epoch: assignment.epoch,
        writer: assignment.active,
        decidedAtMs: nowMs,
    };
    const writer = input.observations.find((entry) => entry.name === assignment.active);
    if (assignment.sealed || assignment.active === undefined || !writer)
        return {
            ...base,
            action: "hold",
            target: undefined,
            lossWindowMs: undefined,
            reasons: [
                assignment.sealed
                    ? "switch-in-flight"
                    : assignment.active === undefined
                        ? "no-writer"
                        : "writer-not-observed",
            ],
            candidates: [],
        };
    const failing = writer.observation.health !== Health.REACHABLE;
    const required = forecastHeadroomMs(policy.exhaustionHorizonMs, policy.hysteresisFactor);
    const standbys = input.observations.filter((entry) => entry.name !== assignment.active);
    const health = eligibleForActive(standbys, {
        mode: failing ? "failover" : "switch",
        recoveryPointMs: policy.rpoMs,
    });
    const candidates = standbys
        .map((entry, index) => {
        const projection = project(input, entry.name, writer);
        const reasons = (health[index]?.reasons ?? []).map(standbyReason);
        const eligibleSoFar = health[index]?.eligible === true;
        const short = $short;
        const feasibility = $rank;
        if (short)
            reasons.push(\`\${projection.exhaustedUnit ?? "allowance"} runs out in \${span(projection.exhaustsInMs)}\`);
        if (!projection.verdict.ok)
            reasons.push(projection.verdict.code);
        reasons.push(...projection.unknowns);
        return {
            backend: entry.name,



            eligible: $eligible,
            feasibility,
            lagMs: entry.observation.lagMs,
            duration: projection.exhaustsInMs === "never" ||
                projection.exhaustsInMs === "unknown"
                ? -1n
                : projection.exhaustsInMs,
            reasons,
            latency: entry.observation.probeLatencyMs ?? Number.MAX_SAFE_INTEGER,
        };
    })
        .sort((left, right) => Number(right.eligible) - Number(left.eligible) ||
        FEASIBILITY_RANK[left.feasibility] -
            FEASIBILITY_RANK[right.feasibility] ||
        (failing
            ? (left.lagMs ?? Number.MAX_SAFE_INTEGER) -
                (right.lagMs ?? Number.MAX_SAFE_INTEGER)
            : compareDuration(left.duration,right.duration)) || left.latency - right.latency ||
        (left.backend < right.backend
            ? -1
            : left.backend > right.backend
                ? 1
                : 0))
        .map(({ latency: _latency,duration, ...candidate }) => ({...candidate,exhaustsInMs:reportDuration(duration),}));
    const best = candidates.find((candidate) => candidate.eligible);
    if (failing) {
        const cause = \`writer-\${healthReason(writer)}\`;
        if (!failingLongerThan(writer.observation, policy.failoverAfterMs))
            return {
                ...base,
                action: "hold",
                target: undefined,
                lossWindowMs: undefined,
                reasons: [cause, "awaiting-failover-threshold"],
                candidates,
            };
        if (best === undefined)
            return {
                ...base,
                action: "hold",
                target: undefined,
                lossWindowMs: undefined,
                reasons: [cause, "no-standby-within-rpo"],
                candidates,
            };
        return {
            ...base,
            action: "failover",
            target: best.backend,
            lossWindowMs: best.lagMs,
            reasons: [cause],
            candidates,
        };
    }
    const projection = project(input, writer.name, writer);
    const signals = [];
    if ($pressure)
        signals.push(\`\${projection.exhaustedUnit ?? "allowance"}-exhaustion-projected\`);
    if (!projection.verdict.ok)
        signals.push(\`budget-infeasible:\${projection.verdict.code}\`);
    if (signals.length === 0)
        return {
            ...base,
            action: "keep",
            target: undefined,
            lossWindowMs: undefined,
            reasons: ["writer-healthy"],
            candidates,
        };
    if ($disabled)
        return {
            ...base,
            action: "keep",
            target: undefined,
            lossWindowMs: undefined,
            reasons: [...signals, "on-failure-only"],
            candidates,
        };
    if ($early)
        return {
            ...base,
            action: "keep",
            target: undefined,
            lossWindowMs: undefined,
            reasons: [...signals, "minimum-dwell-not-reached"],
            candidates,
        };
    if (best === undefined)
        return {
            ...base,
            action: "keep",
            target: undefined,
            lossWindowMs: undefined,
            reasons: [...signals, "no-feasible-standby"],
            candidates,
        };
    return {
        ...base,
        action: "switch",
        target: best.backend,
        lossWindowMs: undefined,
        reasons: signals,
        candidates,
    };
}`;
const writerTree = parse(read("../dist/policy.js"));
const writers = writerTree.statements.filter(
	(s) => ts.isFunctionDeclaration(s) && s.name?.text === "decideFleet",
);
const writer = writers[0];
ok(writers.length === 1 && writer);
bind(parse(writerPattern), parse(writer.getText()), holes);
const scores = writerTree.statements.filter(
	(s) =>
		ts.isVariableStatement(s) &&
		s.declarationList.declarations.some(
			(d) => d.name.getText() === "FEASIBILITY_RANK",
		),
);
const score = scores[0];
ok(scores.length === 1 && score);
bind(
	parse("const FEASIBILITY_RANK={feasible:0,unknown:1,infeasible:2};"),
	parse(score.getText()),
	holes,
);
atoms.clear();
for (const [key, value] of Object.entries({
	'projection.exhaustsInMs !== "never"': "(distinct time (- 1))",
	'projection.exhaustsInMs !== "unknown"': "(distinct time (- 2))",
	"projection.exhaustsInMs": "time",
	"projection.verdict.ok": "ok",
	"projection.unknowns.length": "missing",
	"policy.exhaustionHorizonMs": "horizon",
	required: "required",
	short: "short",
	"0": "0",
	'"infeasible"': "2",
	'"unknown"': "1",
	'"feasible"': "0",
	eligibleSoFar: "healthy",
	failing: "failing",
	'feasibility === "feasible"': "(= rank 0)",
	nowMs: "now",
	"assignment.decidedAtMs": "previous",
	"policy.minDwellMs": "dwell",
	'policy.migration === "on-failure"': "disabled",
}))
	atoms.set(key, value);
ops.set("<=", "<=");
const policy = read("FleetWriter.smt2").replace(/@(\w+)/g, (_, key: string) => {
	const term = holes.get("$" + key);
	ok(term, key);
	holes.delete("$" + key);
	return emit(term);
});
strictEqual(holes.size, 0);
strictEqual(solve(policy), "unsat\nsat\nsat\nsat\nsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(< time required)", "(<= time required)"],
	["(distinct time (- 2))", "true"],
	["(not ok)", "false"],
	["(> missing 0)", "false"],
	["(or failing (= rank 0))", "(= rank 0)"],
	["(and healthy", "(and true"],
	["(<= time horizon)", "(< time horizon)"],
	["(< (- now previous) dwell)", "(<= (- now previous) dwell)"],
	["(or disabled early)", "early"],
	["(not mature)", "false"],
	["(not ready)", "false"],
] as const) {
	ok(policy.includes(from), from);
	strictEqual(solve(policy.replace(from, to)).split("\n")[0], "sat", from);
}
console.log(
	"Writer headroom, budget feasibility, planned switching and emergency decisions match the action partition",
);
