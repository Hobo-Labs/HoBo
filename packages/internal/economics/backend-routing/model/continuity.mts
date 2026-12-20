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
const pattern = `import { BackendFleetError } from "./errors.js";
import { DEFAULT_FLEET_POLICY, parseFleetPolicy, } from "./policy.js";
export const MIN_COPY_INTERVAL_MS = $minimum;
function requireCount(value, field) {
    if ($invalid)
        throw new BackendFleetError("FLEET_CONFIGURATION_INVALID", field + " must be a non-negative safe integer", { detail: { field } });
}
export function continuityFleetPlan(request) {
    if ($badLoss)
        throw new BackendFleetError("FLEET_CONFIGURATION_INVALID", "unknown loss policy", { detail: { field: "onLoss" } });
    if ($missingMigration)
        throw new BackendFleetError("FLEET_CONFIGURATION_INVALID", "missing migration mode", { detail: { field: "migration" } });
    requireCount(request.standbys, "standbys");
    requireCount(request.recoveryPointMs, "recoveryPointMs");
    requireCount(request.backupEveryMs, "backupEveryMs");
    requireCount(request.backupsKept, "backupsKept");
    if (request.monthlyBudgetMicros !== undefined)
        requireCount(request.monthlyBudgetMicros, "monthlyBudgetMicros");
    const rebuild = request.onLoss === "rebuild";
    if ($rejected)
        throw new BackendFleetError("FLEET_CONFIGURATION_INVALID", "a copied standby needs a recovery point of at least 1000 ms", { detail: { field: "recoveryPointMs" } });
    const continuous = request.migration === "continuous";
    const fleet = parseFleetPolicy({
        migration: request.migration,
        rpoMs: $objective,
        failoverAfterMs: request.failoverAfterMs,
        exhaustionHorizonMs: DEFAULT_FLEET_POLICY.exhaustionHorizonMs,
        hysteresisFactor: DEFAULT_FLEET_POLICY.hysteresisFactor,
        minDwellMs: continuous
            ? DEFAULT_FLEET_POLICY.minDwellMs
            : Number.MAX_SAFE_INTEGER,
    });
    const copy = $cold ? "cold" : "snapshot";
    return Object.freeze({
        tier: request.tier,
        fleet,
        standbys: request.standbys,
        copy,
        copyEveryMs: $cadence,
        backups: Object.freeze({
            everyMs: request.backupEveryMs,
            kept: request.backupsKept,
        }),
        monthlyBudgetMicros: request.monthlyBudgetMicros,
    });
}
export function continuityBudgetCheck(plan, host) {
    return (request) => {
        const ceiling = plan.monthlyBudgetMicros;
        requireCount(request.costBoundMicros, "costBoundMicros");
        if (ceiling !== undefined)
            requireCount(ceiling, "monthlyBudgetMicros");
        if ($over)
            return {
                ok: false,
                code: "continuity-budget-exceeded",
                reason: \`\${request.backend} would cost \${request.costBoundMicros} micro-USD this period, over the declared \${ceiling}\`,
            };
        return (host?.(request) ?? {
            ok: true,
            code: "continuity-budget-ok",
            reason: ceiling === undefined ? "no declared ceiling" : "within ceiling",
        });
    };
}
export function continuityShortfalls(plan, running) {
    requireCount(running.standbys, "standbys");
    requireCount(running.tickEveryMs, "tickEveryMs");
    if (running.vendors !== undefined)
        requireCount(running.vendors, "vendors");
    if (running.witnesses !== undefined)
        requireCount(running.witnesses, "witnesses");
    const shortfalls = [];
    if ($short)
        shortfalls.push({
            code: "continuity-standbys-short",
            message: \`\${plan.tier} asks for \${plan.standbys} standby(s); \${running.standbys} configured backend(s) can serve as one. Configure another backend so one outage is a failover.\`,
        });
    const limit = $limit;
    if ($late)
        shortfalls.push({
            code: "continuity-copy-too-slow",
            message: \`the copy interval is \${running.tickEveryMs} ms and must be between 1 and \${limit} ms.\`,
        });
    const voters = $voters;
    if ($quorum)
        shortfalls.push({
            code: "continuity-no-quorum",
            message: \`\${voters} members cannot keep a majority when one fails, so a failover waits for the operator. Add a witness (a few rows on any third backend) or another standby.\`,
        });
    if ($unknown)
        shortfalls.push({
            code: "continuity-vendor-diversity-unknown",
            message: "backend failure-domain diversity is unverified; distinct member names do not establish independent vendors.",
        });
    else if ($single)
        shortfalls.push({
            code: "continuity-no-vendor-diversity",
            message: "every member is on one vendor, so that vendor's outage stops the data. Configure a backend on another vendor.",
        });
    if ($backup)
        shortfalls.push({
            code: "continuity-backups-unplaced",
            message: \`\${plan.tier} keeps a backup every \${plan.backups.everyMs} ms, and the fleet has no confirmed placement for them. Add a witness (or a backup database) on another failure domain.\`,
        });
    return Object.freeze(shortfalls);
}
`;
const holes = new Map<string, ts.Node>();
bind(parse(pattern), parse(read("../dist/continuity.js")), holes);
const atoms = new Map(
	Object.entries({
		"Number.isSafeInteger(value)": "safe",
		value: "value",
		rebuild: "rebuild",
		'request.onLoss !== "rebuild"': "(not rebuild)",
		'request.onLoss !== "restore"': "(not restore)",
		"request.migration === undefined": "missing",
		"request.standbys": "requested",
		"request.recoveryPointMs": "rpo",
		'plan.copy === "snapshot"': "(not cold)",
		"running.tickEveryMs": "tick",
		limit: "limit",
		"Number.MAX_SAFE_INTEGER": "maxInt",
		'copy === "cold"': "cold",
		"plan.fleet.rpoMs": "objective",
		MIN_COPY_INTERVAL_MS: "minimum",
		"plan.copyEveryMs": "every",
		"BigInt(running.standbys)": "live",
		"BigInt(running.witnesses ?? 0)": "witnesses",
		"running.vendors === undefined": "(not verified)",
		"running.vendors ?? 0": "(ite verified vendors 0)",
		"running.backupsPlaced === false": "(and reported (not placed))",
		"running.backupsPlaced !== true": "(not (and reported placed))",
		"plan.backups.everyMs": "interval",
		"running.standbys": "live",
		"plan.standbys": "requested",
		voters: "voters",
		"ceiling !== undefined": "present",
		"request.costBoundMicros": "cost",
		ceiling: "cap",
	}),
);
const ops = new Map(
	Object.entries({
		"&&": "and",
		"||": "or",
		"+": "+",
		"===": "=",
		"<": "<",
		">": ">",
	}),
);
function emit(n: ts.Node): string {
	const atom = atoms.get(n.getText());
	if (atom) return atom;
	if (ts.isNumericLiteral(n) || ts.isBigIntLiteral(n))
		return BigInt(n.getText().replaceAll("_", "").replace(/n$/, "")).toString();
	if (ts.isParenthesizedExpression(n)) return emit(n.expression);
	if (ts.isConditionalExpression(n))
		return `(ite ${emit(n.condition)} ${emit(n.whenTrue)} ${emit(n.whenFalse)})`;
	if (ts.isCallExpression(n)) {
		const fn = n.expression.getText();
		const [a, b] = n.arguments;
		ok(a);
		if (fn === "Math.floor") {
			strictEqual(n.arguments.length, 1);
			ok(
				ts.isBinaryExpression(a) &&
					a.operatorToken.kind === ts.SyntaxKind.SlashToken,
			);
			strictEqual(a.left.getText(), "request.recoveryPointMs");
			strictEqual(a.right.getText(), "2");
			return `(div ${emit(a.left)} ${emit(a.right)})`;
		}
		ok(fn === "Math.min" || fn === "Math.max");
		strictEqual(n.arguments.length, 2);
		ok(b);
		const left = emit(a),
			right = emit(b);
		return `(ite (${fn === "Math.min" ? "<" : ">"} ${left} ${right}) ${left} ${right})`;
	}
	if (
		ts.isPrefixUnaryExpression(n) &&
		n.operator === ts.SyntaxKind.ExclamationToken
	)
		return `(not ${emit(n.operand)})`;
	ok(ts.isBinaryExpression(n), n.getText());
	const op = ops.get(n.operatorToken.getText());
	ok(op);
	return `(${op} ${emit(n.left)} ${emit(n.right)})`;
}
const proof = read("Continuity.smt2").replace(/@(\w+)/g, (_, key: string) => {
	const node = holes.get("$" + key);
	ok(node);
	holes.delete("$" + key);
	return emit(node);
});
strictEqual(holes.size, 0);
strictEqual(solve(proof), "unsat\nsat\nsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	["() Int 15000)", "() Int 14999)"],
	["(ite rebuild maxInt rpo)", "rpo"],
	["(ite cold 0", "(ite cold 1"],
	["(> minimum", "(< minimum"],
	["(< every objective)", "(> every objective)"],
	["(not restore)", "true"],
	["() Bool missing)", "() Bool false)"],
	["(not verified)", "false"],
	["(ite verified vendors 0)", "0"],
	["(> interval 0)", "true"],
	["(not (and reported placed))", "(and reported (not placed))"],
	["(not safe)", "false"],
	["(< rpo 1000)", "false"],
	["(or rebuild", "(or false"],
	["(> tick limit)", "(> tick every)"],
	["(= tick 0)", "false"],
	["(+ 1 live)", "live"],
	["(< voters 3)", "(< voters 2)"],
	["(< live requested)", "false"],
	["(> cost cap)", "(>= cost cap)"],
	["(ite over false host)", "host"],
] as const) {
	ok(proof.includes(from), from);
	strictEqual(solve(proof.replace(from, to)).split("\n")[0], "sat", from);
}
console.log(
	"Continuity preserves cap precedence and reports copy and single-failure quorum shortfalls",
);
const half = read("CopyCadence.smt2");
strictEqual(solve(half), "unsat\nsat\nsat");
for (const [from, to, ms] of [
	["fp.roundToIntegral RTN", "fp.roundToIntegral RNE", 3],
	["#x4000000000000000", "#x4008000000000000", 2],
] as const) {
	ok(half.includes(from));
	strictEqual(
		solve(
			half
				.replace(from, to)
				.replace(
					"(declare-const ms (_ BitVec 53))",
					`(define-fun ms () (_ BitVec 53) (_ bv${ms} 53))`,
				),
		).split("\n")[0],
		"sat",
		from,
	);
}
console.log(
	"Binary64 copy intervals agree with integer halving on all 53-bit millisecond values",
);
