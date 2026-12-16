import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { verifyCompiler } from "../../internal/economics/routing/model/compiler.mts";
import { verifyFrontier } from "../../internal/economics/routing/model/frontier.mts";
import { bind, parse } from "../../internal/economics/routing/model/syntax.mts";

const holes = new Map<string, ts.Node>();
const read = (path: string) =>
	readFileSync(new URL(path, import.meta.url), "utf8");
bind(
	parse(`import { admitFleetTransition, parseNetwork, quoteNetwork, route, } from "@hobo/economics-backend-routing/network";
import { compareDecimal, parseComparisonRequest, parseDecimal, } from "@hobo/economics-calculator";
function parsePricedObservation(observation, currency) {
    const { revision, expires, fleet } = observation;
    if (!Number.isSafeInteger(revision) ||
        revision < 1 ||
        !Number.isSafeInteger(expires))
        throw new RangeError("invalid routing revision or expiration");
    const network = parseNetwork(observation.network);
    const pricing = parseComparisonRequest(observation.pricing);
    if (pricing.at !== network.now ||
        pricing.offers.some((o) => o.currency !== currency))
        throw new RangeError("inconsistent quote time or currency");
    if (pricing.budget !== undefined) {
        const budget = parseDecimal(pricing.budget);
        if (!budget ||
            compareDecimal(budget, {
                coefficient: BigInt(network.budgetMicros),
                scale: 6,
            }) !== 0)
            throw new RangeError("inconsistent budget");
    }
    if (network.resources.length !== pricing.offers.length)
        throw new RangeError("price every reservation");
    return { network: quoteNetwork(network, pricing), revision, expires, fleet };
}
export function routingActor(fleetId, currency, ports) {
    if (!fleetId || !currency)
        throw new RangeError("missing routing scope");
    const commit = ports.journal(fleetId);
    let tail = Promise.resolve();
    async function processObservation(signal) {
        const { network, revision, expires, fleet } = parsePricedObservation(signal, currency);
        const stamp = { revision, observed: network.now };
        const validUntil = network.resources.reduce((until, r) => Math.min(until, $expiry), expires);
        function current(lower) {
            const now = ports.now();
return $valid ? now : undefined;
        }
        const decision = route(network);
        async function hold(reason) {
            await commit({ ...stamp, kind: "hold" });
            return { status: "held", reason, decision };
        }
if($reject)
            return hold(decision.status);
        const checked = current(network.now);
if($stale)
            return hold("expired");
if($writer)
            return hold("writer requires fenced transition");
if($veto)
            return hold("fleet veto");
        const plan = decision.plan;
        const evidence = JSON.stringify([
            fleetId,
            revision,
            network.now,
            validUntil,
            currency,
            network.budgetMicros,
            plan,
            network.demands.map((d) => [
                d.id,
                d.incumbent,
                d.writer,
                d.epoch,
                d.paths.map((p) => [p.id, p.hops, p.epoch]),
            ]),
        ]);
        await commit({ ...stamp, kind: "reserve", evidence });
if($expired) {
            await commit({ kind: "settle", revision, evidence, success: false });
            return {
                status: "held",
                reason: "expired before apply",
                decision,
            };
        }
        const action = {
            fleetId,
            revision,
            evidence,
            expires: validUntil,
            currency,
            network,
            plan,
        };
        if (fleet)
            action.fleet = fleet;
        const receipt = await ports.apply(structuredClone(action));
if($mismatch)
            throw new Error("unmatched routing receipt");
if($submitted)
            return { status: "pending", revision, evidence, decision };
const success=$success;
        await commit({ kind: "settle", revision, evidence, success });
        return { status: receipt.outcome, decision };
    }
    return {
        receive(input) {
            const signal = structuredClone(input);
            const result = tail.then(() => processObservation(signal));
            tail = result.then(() => undefined, () => undefined);
            return result;
        },
    };
}
`),
	parse(read("../dist/matching/routing/actor.js")),
	holes,
);
const atoms = new Map(
	Object.entries({
		"Number.isSafeInteger(now)": "safe",
		now: "clock",
		lower: "lower",
		validUntil: "until",
		'decision.status !== "optimal"': "(not optimal)",
		"checked === undefined": "(not (valid safe1 observed first))",
		"current(checked) === undefined": "(not (valid safe2 first second))",
		"network.demands.some((d) => d.writer)": "writer",
		fleet: "fleet",
		'"writer" in fleet': "fencing",
		"network.demands.length !== 1": "(not single)",
		"admitFleetTransition(network, fleet)": "admitted",
		"receipt.revision !== revision": "(not matchesRevision)",
		"receipt.evidence !== evidence": "(not matchesEvidence)",
		"receipt.outcome": "result",
		'"applied"': "1",
		'"refused"': "2",
		'"submitted"': "3",
	}),
);
const operators = new Map([
	["===", "="],
	["!==", "distinct"],
	["&&", "and"],
	["||", "or"],
	["<", "<"],
	["<=", "<="],
]);
function emit(node: ts.Node): string {
	const name = atoms.get(node.getText());
	if (name) return name;
	if (ts.isParenthesizedExpression(node)) return emit(node.expression);
	if (
		ts.isPrefixUnaryExpression(node) &&
		node.operator === ts.SyntaxKind.ExclamationToken
	)
		return `(not ${emit(node.operand)})`;
	ok(ts.isBinaryExpression(node), node.getText());
	const op = operators.get(node.operatorToken.getText());
	ok(op);
	return `(${op} ${emit(node.left)} ${emit(node.right)})`;
}
const expression = holes.get("$expiry");
ok(expression);
holes.delete("$expiry");
atoms.set("r.observedAt", "time");
atoms.set("network.maxAge", "maxAge");
atoms.set("1", "1");
operators.set("+", "+");
const bound = emit(expression);
const shorten = `(define-fun shorten ((old Int)(time Int)) Int (ite (< old ${bound}) old ${bound}))`;
const stale = verifyCompiler().terms.get("stale");
ok(stale);
const invalid = `(define-fun invalid ((time Int)) Bool (let ((observed time)(now observed)(age maxAge)) ${stale}))`;
const dispatch = read("Dispatch.smt2").replace(
	/^\(define-fun shorten .*$/m,
	shorten,
);
const premise = dispatch.match(/^ (\(<= until cutoff\).*?)\)\)$/m)?.[1];
ok(premise);
const expiry = read("ResourceExpiry.smt2")
	.replace("; compiled", `${shorten}\n${invalid}`)
	.replace("@premise", premise);
strictEqual(check(expiry), "unsat\nsat\nunsat\nsat\nsat\nsat");
for (const [from, to] of [
	[bound, "(+ time maxAge)"],
	[stale, "false"],
	["(or staleInput (invalid (stamp size)))", "(invalid (stamp size))"],
	["(ite (< next until) size witness)", "witness"],
] as const)
	strictEqual(check(expiry.replaceAll(from, to)).split("\n")[2], "sat", from);
console.log(
	"Compiled observation expiry and stale scan establish the dispatch premises",
);
const definitions = [...holes].map(([id, node]) => {
	const args = id === "$valid" ? "((safe Bool)(lower Int)(clock Int))" : "()";
	return `(define-fun ${id === "$writer" ? "writerBlock" : id.slice(1)} ${args} Bool ${emit(node)})`;
});
function check(script: string) {
	return execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:60"], {
		input: script,
		encoding: "utf8",
	}).trim();
}
const mailbox = read("Mailbox.smt2").replace(
	"; guards",
	definitions.join("\n"),
);
strictEqual(check(mailbox), "sat\nunsat");
for (const guard of definitions) {
	strictEqual(
		check(mailbox.replace(guard, guard.replace(/\) Bool .*$/, ") Bool true)"))),
		"sat\nsat",
		guard,
	);
}
const journal = read("Journal.smt2");
strictEqual(check(journal), "unsat\nsat\nunsat");
for (const guard of [
	"(not pending)",
	"(> incoming revision)",
	"(>= stamp observed)",
	"(= incoming revision)",
]) {
	strictEqual(check(journal.replace(guard, "true")), "unsat\nsat\nsat", guard);
}
console.log(
	"Actor admission, dispatch, receipt and unbounded journal safety obligations passed",
);

const gates = mailbox.split("(check-sat)")[0];
ok(gates);
ok(gates.includes("(define-fun dispatch"));
const combined = [
	verifyFrontier(),
	gates.replace("(set-logic ALL)", "").replaceAll(/\bvalid\b/g, "clockValid"),
	dispatch,
].join("\n");
const sections = combined.split("(define-fun safeIssue");
strictEqual(sections.length, 2);
const [premises] = sections;
ok(premises);
export const dispatchContext = premises.replaceAll("(check-sat)", "");
strictEqual(check(combined), "unsat\nunsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(= answer successCode)", "found"],
	["(<= until cutoff)", "true"],
	["(and (not staleInput) (= answer successCode))", "(= answer successCode)"],
	["(le f rival) (<= (value chosen) (value f))", "true"],
] as const) {
	strictEqual(check(combined.replace(from, to)).split("\n")[1], "sat", from);
}
console.log(
	"Solver and actor composition excludes suboptimal, stale and incomplete dispatch",
);
