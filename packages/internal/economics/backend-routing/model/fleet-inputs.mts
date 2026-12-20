import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { bind, parse } from "@hobo/economics-calculator/model/bind";
import { identifierPattern } from "@hobo/economics-calculator/model/language";
import ts from "typescript";

const read = (path: string) =>
	readFileSync(new URL(path, import.meta.url), "utf8");
const solve = (input: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:30"], {
		input,
		encoding: "utf8",
	}).trim();
const policy = `export const FLEET_OVERAGE_KINDS = Object.freeze([
    "hard-stop",
    "metered",
    "unknown",
]);
function refuse(message, field) {
    throw new BackendFleetError("FLEET_CONFIGURATION_INVALID", message, {
        detail: { field },
    });
}
export function memberName(value, field = "backend") {
    if ($badBackend) return refuse(\`\${field} must be a short lower-case token\`, field);
    try {
        return parseMemberName(value, field);
    }
    catch {
        return refuse(\`\${field} must be a short lower-case token\`, field);
    }
}
function quantity(value, field) {
    if ($badQuantity)
        refuse(\`\${field} must be a non-negative integer\`, field);
}

function price(value, field) {
    if ($badPrice)
        refuse(\`\${field} must be a non-negative number\`, field);
}

export function parseFleetFinancialModel(input) {
    const backend = memberName(input.backend);
    if ($badPlan)
        refuse("plan must be a short lower-case name", "plan");
    quantity(input.fixedMonthlyFeeMicros, "fixedMonthlyFeeMicros");
    const units = new Set();
    for (const allowance of input.allowances) {
        if (!FLEET_USAGE_UNITS.includes(allowance.unit))
            refuse("allowance unit is not a known unit", "unit");
        if (units.has(allowance.unit))
            refuse("each unit has at most one allowance", "unit");
        units.add(allowance.unit);
        quantity(allowance.included, "included");
        price(allowance.meteredMicrosPerUnit, "meteredMicrosPerUnit");
        if (!FLEET_OVERAGE_KINDS.includes(allowance.beyond))
            refuse("overage kind is not a known kind", "beyond");
        if ($mismatch)
            refuse("exactly a metered allowance carries a price", "beyond");
    }
    if ($badEvidence)
        refuse("evidence needs a source and a YYYY-MM-DD date", "evidence");
    return Object.freeze({
        backend,
        plan: input.plan,
        fixedMonthlyFeeMicros: input.fixedMonthlyFeeMicros,
        allowances: Object.freeze(input.allowances.map((allowance) => Object.freeze({ ...allowance }))),
        evidence: Object.freeze({ ...input.evidence }),
    });
}
export const DEFAULT_FLEET_POLICY = Object.freeze({
    rpoMs: 20 * 60_000,
    failoverAfterMs: 60_000,
    exhaustionHorizonMs: 3 * 24 * 3_600_000,
    hysteresisFactor: 2,
    minDwellMs: 3_600_000,
});
export function parseFleetPolicy(input) {
    if ($badMigration) refuse("unknown migration mode", "migration");
    for (const [field, value] of [
        ["rpoMs", input.rpoMs],
        ["failoverAfterMs", input.failoverAfterMs],
        ["exhaustionHorizonMs", input.exhaustionHorizonMs],
        ["minDwellMs", input.minDwellMs],
    ])
        if ($badTime)
            refuse(\`\${field} must be a non-negative integer\`, field);
    if ($factor)
        refuse("hysteresisFactor must be at least 1", "hysteresisFactor");
    return Object.freeze({ ...input });
}
`;
const routing = `export const FLEET_OFFER_TIERS = Object.freeze([
    "free",
    "prepaid",
    "payg",
]);
export function parseFleetOffer(input) {
    if (!FLEET_OFFER_TIERS.includes(input.tier))
        throw new BackendFleetError("FLEET_CONFIGURATION_INVALID", "offer tier is not a known tier", { detail: { field: "tier" } });
    if (input.capMicros !== undefined &&
        (!Number.isSafeInteger(input.capMicros) || input.capMicros < 0))
        throw new BackendFleetError("FLEET_CONFIGURATION_INVALID", "capMicros must be a non-negative integer", { detail: { field: "capMicros" } });
    return Object.freeze({
        model: $nested,
        tier: input.tier,
        capMicros: input.capMicros,
    });
}
export const DEFAULT_FLEET_ROUTING_MARKS = Object.freeze({
    switchAt: 0.9,
    switchBackBelow: 0.8,
    minDwellMs: 3_600_000,
    failoverAfterMs: 60_000,
});
export function parseFleetRoutingMarks(input) {
    const fraction = (value) => $fraction;
    if (!fraction(input.switchAt) || !fraction(input.switchBackBelow))
        throw new BackendFleetError("FLEET_CONFIGURATION_INVALID", "switchAt and switchBackBelow must be fractions in (0, 1]", { detail: { field: "switchAt" } });
    if ($overlap)
        throw new BackendFleetError("FLEET_CONFIGURATION_INVALID", "switchBackBelow must be lower than switchAt, or the fleet flaps", { detail: { field: "switchBackBelow" } });
    for (const [field, value] of [
        ["minDwellMs", input.minDwellMs],
        ["failoverAfterMs", input.failoverAfterMs],
    ])
        if (!Number.isSafeInteger(value) || value < 0)
            throw new BackendFleetError("FLEET_CONFIGURATION_INVALID", \`\${field} must be a non-negative integer\`, { detail: { field } });
    return Object.freeze({ ...input });
}
`;
const core = new URL(import.meta.resolve("@hobo/fleet-core"));
const index = readFileSync(core, "utf8");
ok(index.includes('export * from "./ids.js";'));
const ids = parse(readFileSync(new URL("ids.js", core), "utf8"));
const name = "^[a-z0-9][a-z0-9_-]{0,62}$";
for (const [target, source] of [
	["const SHORT_NAME =", `const SHORT_NAME = /${name}/u;`],
	[
		"function isMemberName(",
		"function isMemberName(value){return SHORT_NAME.test(value);}",
	],
	[
		"export function parseMemberName(",
		'export function parseMemberName(value,field="name"){if(!isMemberName(value)) throw new FleetParseError(field,`${field} must be a short lower-case token`); return value;}',
	],
] as const) {
	const matches = ids.statements.filter((s) => s.getText().startsWith(target));
	const statement = matches[0];
	ok(statement && matches.length === 1);
	bind(parse(source), parse(statement.getText()), new Map());
}
identifierPattern(name);
const planFirst = "[a-z0-9]";
const planRest = "[a-z0-9 ._-]";
const sourceUnit = "[^\\n]";
const cue = read("../data-models/backend_routing.cue");
for (const [field, expression] of [
	["#FleetBackendId", name],
	["plan", `^${planFirst}${planRest}{0,63}$`],
	["source", "^.{1,300}$"],
	["observedAt", "^[0-9]{4}-[0-9]{2}-[0-9]{2}$"],
] as const)
	ok(
		cue
			.split("\n")
			.some(
				(line) =>
					line.trim().replace(/\s+/g, " ") ===
					`${field}: string & =~"${expression}"`,
			),
		field,
	);
const first = new RegExp(planFirst, "u");
const rest = new RegExp(planRest, "u");
const source = new RegExp(sourceUnit, "u");
for (let point = 0; point <= 0x10ffff; ++point) {
	const symbol = String.fromCodePoint(point);
	const token = (point >= 48 && point <= 57) || (point >= 97 && point <= 122);
	strictEqual(first.test(symbol), token);
	strictEqual(rest.test(symbol), token || " ._-".includes(symbol));
	strictEqual(source.test(symbol), point !== 10);
}
const primitive = parse(read("../dist/json.js")).statements.find(
	(s) => ts.isFunctionDeclaration(s) && s.name?.text === "isJournalString",
);
ok(primitive);
bind(
	parse(
		'export function isJournalString(value){return typeof value === "string";}',
	),
	parse(primitive.getText()),
	new Map(),
);
const holes = new Map<string, ts.Node>();
for (const [file, pattern, imports] of [
	[
		"policy",
		policy,
		[
			'import {isJournalString} from "./json.js";',
			'import {forecastCostMicros,forecastHeadroomMs,forecastUsage,isBillingDay,} from "@hobo/economics-calculator";',
			'import {Health,parseMemberName,} from "@hobo/fleet-core";',
			'import {FLEET_LEVEL_UNITS,FLEET_USAGE_UNITS,} from "./usage.js";',
		],
	],
	[
		"routing",
		routing,
		[
			'import {healthReason,memberName,parseFleetFinancialModel,} from "./policy.js";',
		],
	],
] as const) {
	const tree = parse(read(`../dist/${file}.js`));
	const nodes = tree.statements.filter((s) => !ts.isImportDeclaration(s));
	const expected = parse(pattern);
	for (const [index, statement] of expected.statements.entries()) {
		const actual = nodes[index];
		ok(actual);
		bind(parse(statement.getText()), parse(actual.getText()), holes);
	}
	for (const source of imports) {
		const expected = parse(source).statements[0];
		ok(expected && ts.isImportDeclaration(expected));
		const matches = tree.statements.filter(
			(s) =>
				ts.isImportDeclaration(s) &&
				s.moduleSpecifier.getText() === expected.moduleSpecifier.getText(),
		);
		const actual = matches[0];
		ok(actual && matches.length === 1);
		bind(parse(expected.getText()), parse(actual.getText()), holes);
	}
}
const ops = new Map(
	Object.entries({
		"&&": "and",
		"||": "or",
		"<": "<",
		">": ">",
		"<=": "<=",
		">=": ">=",
		"!==": "distinct",
	}),
);
function emit(n: ts.Node, key: string): string {
	const value =
		key === "fraction"
			? "v"
			: key === "badPrice"
				? "price"
				: key === "badTime"
					? "duration"
					: "amount";
	const atom = new Map(
		Object.entries({
			"isJournalString(value)": "backendText",
			"isJournalString(input.plan)": "planText",
			[`/^${planFirst}${planRest}{0,63}$/u.test(input.plan)`]: "planSyntax",
			"isJournalString(input.evidence?.source)": "sourceText",
			[`/^${sourceUnit}{1,300}$/u.test(input.evidence.source)`]: "sourceSyntax",
			"isJournalString(input.evidence.observedAt)": "dayText",
			"isBillingDay(input.evidence.observedAt)": "calendar",
			"value !== undefined": key === "badPrice" ? "priced" : "present",
			"Number.isSafeInteger(value)": "safe",
			"input.migration !== undefined": "(distinct migration 0)",
			'input.migration !== "continuous"': "(distinct migration 1)",
			'input.migration !== "on-failure"': "(distinct migration 2)",
			"Number.isFinite(value)": key === "fraction" ? "f" : "finite",
			"Number.isFinite(input.hysteresisFactor)": "finite",
			"input.hysteresisFactor": "factor",
			"input.switchBackBelow": "low",
			"input.switchAt": "high",
			'allowance.beyond === "metered"': "metered",
			"allowance.meteredMicrosPerUnit !== undefined": "priced",
			"parseFleetFinancialModel(input.model)": "hasModel",
			"input.model": "true",
			"0": "0",
			"1": "1",
			value,
		}),
	).get(n.getText());
	if (atom) return atom;
	if (ts.isParenthesizedExpression(n)) return emit(n.expression, key);
	if (
		ts.isPrefixUnaryExpression(n) &&
		n.operator === ts.SyntaxKind.ExclamationToken
	)
		return `(not ${emit(n.operand, key)})`;
	ok(ts.isBinaryExpression(n), n.getText());
	const op = ops.get(n.operatorToken.getText());
	ok(op);
	return `(${op} ${emit(n.left, key)} ${emit(n.right, key)})`;
}
const proof = read("FleetInputs.smt2").replace(/@(\w+)/g, (_, key: string) => {
	const term = holes.get("$" + key);
	ok(term, key);
	holes.delete("$" + key);
	return emit(term, key);
});
strictEqual(holes.size, 0);
strictEqual(solve(proof), "unsat" + "\nsat".repeat(7) + "\nunsat\nsat\nsat");
for (const [from, to, index] of [
	["(distinct migration 0)", "true", 8],
	["(distinct migration 1)", "true", 8],
	["(distinct migration 2)", "true", 8],
	["(< duration 0)", "(<= duration 0)", 8],
	...[
		"backendText",
		"planText",
		"planSyntax",
		"sourceText",
		"sourceSyntax",
		"dayText",
		"calendar",
	].map((name) => [`(not ${name})`, "false", 0] as const),
	["(not safe)", "false", 0],
	["(< price 0)", "(<= price 0)", 0],
	["(distinct metered priced)", "false", 0],
	["(not seen)", "true", 0],
	["(store used unit true)", "used", 0],
	["(and backendSyntax (not", "(and true (not", 0],
	["(or (not step) accept)", "accept", 0],
	["(and priorOK (or", "(and true (or", 0],
	["(ite step next used)", "used", 0],
	["(ite step 1 0)", "0", 0],
	["(=> (= processed 0) priorOK)", "true", 0],
	["capOK hasModel", "capOK true", 0],
	["(>= low high)", "(> low high)", 8],
	["(<= v 1)", "(< v 1)", 8],
	["(< factor 1)", "(<= factor 1)", 8],
] as const) {
	ok(proof.includes(from), from);
	strictEqual(solve(proof.replace(from, to)).split("\n")[index], "sat", from);
}
console.log(
	"Offer admission checks its nested model, unique units, metered prices, thresholds and headroom",
);
