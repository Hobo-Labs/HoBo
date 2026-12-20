import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { verifyCompiler } from "../../internal/economics/routing/model/compiler.mts";
import {
	staleGate,
	verifyFrontier,
} from "../../internal/economics/routing/model/frontier.mts";
import { bind, parse } from "../../internal/economics/routing/model/syntax.mts";

const holes = new Map<string, ts.Node>();
const read = (path: string) =>
	readFileSync(new URL(path, import.meta.url), "utf8");
bind(
	parse(`import { admitFleetTransition, parseNetwork, quoteNetwork, route, } from "@hobo/economics-backend-routing/network";
import { compareDecimal, parseComparisonRequest, parseDecimal, } from "@hobo/economics-calculator";
import { isJsonObject, } from "@hobo/economics-pricing";
function evidenceField(key,value){
 if($transformed)throw new RangeError("transformed routing evidence");
 if($missingSlot)throw new RangeError("missing routing evidence");
 if($array ? $irregular : $exotic)throw new RangeError("invalid routing evidence");
 if(Object.is(value,-0)){
  if(!("rawJSON" in JSON)||!(JSON.rawJSON instanceof Function))throw new RangeError("signed zero evidence unavailable");
  return JSON.rawJSON("-0");
 }
 return value;
}
function parsePricedObservation(observation, currency) {
    const { revision, expires, fleet } = observation;
    if ($invalid)
        throw new RangeError("invalid routing revision or expiration");
    const network = parseNetwork(observation.network);
    const pricing = parseComparisonRequest(observation.pricing);
    if ($time ||
        pricing.offers.some((o) => $different))
        throw new RangeError("inconsistent quote time or currency");
    if (pricing.budget !== undefined) {
        const budget = parseDecimal(pricing.budget);
        if (!budget ||
            compareDecimal(budget, {
                coefficient: BigInt(network.budgetMicros),
                scale: $digits,
            }) !== 0)
            throw new RangeError("inconsistent budget");
    }
    if ($missing)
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
        const payload = $payload;
if ($hasFleet)
 payload.fleet = $authorization;
const evidence = JSON.stringify(payload,evidenceField);
await commit({ ...stamp, kind: "reserve", evidence });
if($expired) {
            await commit({ kind: "settle", revision, evidence, success: false });
            return {
                status: "held",
                reason: "expired before apply",
                decision,
            };
        }
        const action = { ...payload, evidence };
const receipt = await ports.apply(structuredClone(action));
        const outcome = receipt.outcome;
if($mismatch)
            throw new Error("unmatched routing receipt");
if($submitted)
            return { status: "pending", revision, evidence, decision };
const success=$success;
        await commit({ kind: "settle", revision, evidence, success });
        return { status: $reported, decision };
    }
    return {
        receive(input) {
            const signal = $clone;
            const result = $predecessor.then(() => processObservation($argument));
            tail = $completion.then($successReaction, $failureReaction);
            return $promise;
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
		outcome: "result",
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
for (const [name, term] of Object.entries({
	"Number.isSafeInteger(revision)": "safeRevision",
	"Number.isSafeInteger(expires)": "safeExpiry",
	"pricing.at": "quoteTime",
	"network.now": "seenAt",
	"network.resources.length": "resources",
	"pricing.offers.length": "offers",
	"o.currency": "current",
	currency: "currency",
	revision: "revision",
	"1": "1",
}))
	atoms.set(name, term);
function observationField(name: string) {
	const key = `$${name}`;
	const node = holes.get(key);
	ok(node, key);
	holes.delete(key);
	return node;
}
for (const [name, term] of Object.entries({
	"!Object.is(this[key], value)": "changed",
	"Number.isNaN(value)": "nan",
	"value === Infinity": "positive",
	"value === -Infinity": "negative",
	"value === undefined": "(= tag 0)",
	"Array.isArray(this)": "slot",
	"Array.isArray(value)": "(= tag 6)",
	"Object.keys(value).length !== value.length": "(distinct keys size)",
	"isJsonObject(value)": "(or (= tag 5) (= tag 7))",
	"Object.getPrototypeOf(value) !== Object.prototype": "(= tag 7)",
}))
	atoms.set(name, term);
const jsonObject = parse(
	read("../../internal/economics/pricing/dist/json.js"),
).statements.find(
	(n) => ts.isFunctionDeclaration(n) && n.name?.text === "isJsonObject",
);
const predicate = parse(
	"export function isJsonObject(value) { return (value !== undefined && value !== null && !Array.isArray(value) && Object(value) === value); }",
).statements[0];
ok(predicate && jsonObject);
bind(predicate, jsonObject, new Map());
const fieldsProof = read("EvidenceData.smt2").replace(
	/@(\w+)/g,
	(_, name: string) => emit(observationField(name)),
);
strictEqual(check(fieldsProof), `sat\nunsat${"\nsat".repeat(4)}`);
for (const [from, to] of [
	["(or changed nan)", "nan"],
	["(and (= tag 0) slot)", "false"],
	["(or changed nan)", "changed"],
	["positive) negative", "false) negative"],
	["positive) negative", "positive) false"],
	["(distinct keys size)", "false"],
	["(and (or (= tag 5) (= tag 7)) (= tag 7))", "false"],
	["(=> (= tag 6) (slotsPass gaps))", "true"],
	["(and prefixValid childValid)", "prefixValid"],
] as const)
	strictEqual(check(fieldsProof.replace(from, to)).split("\n")[1], "sat", from);
console.log(
	"Evidence fields preserve finite JSON data and reject lossy serialization",
);
const arrayProof =
	fieldsProof.split("(check-sat)")[0] + read("EvidenceSlots.smt2");
strictEqual(check(arrayProof), "unsat" + "\nsat".repeat(5));
for (const [from, to] of [
	["(ite occupied valueTag 0)", "valueTag"],
	["(slotMissing readTag true)", "(slotMissing readTag false)"],
	["(and previousPass (not", "(and true (not"],
	["(ite occupied 0 1)", "0"],
	["(+ keys (ite occupied 1 0))", "(+ keys 1)"],
	["(or (not occupied) valuePass)", "true"],
	["(not (slotMissing 0 true))", "true"],
	["(= keysAfter lengthAfter)", "true"],
] as const) {
	ok(arrayProof.includes(from), from);
	strictEqual(check(arrayProof.replace(from, to)).split("\n")[0], "sat", from);
}
console.log(
	"Array evidence checks every index even when extra properties mask missing slots",
);
const treeProof = [
	fieldsProof
		.split("(check-sat)")[0]
		?.replace("(set-logic QF_LIA)", "(set-logic ALL)"),
	read("EvidenceTree.smt2"),
].join("\n");
strictEqual(check(treeProof), `sat\nunsat${"\nsat".repeat(7)}`);
for (const [original, replacement] of [
	["(or slot (distinct tag 0))", "true"],
	["(distinct tag 0)", "(> tag 1)"],
	["(store decoded key roundTrip)", "(store decoded probe roundTrip)"],
	["(store decoded key roundTrip)", "(store decoded key jsonNull)"],
	["(+ count (ite emitted 1 0))", "(+ count 1)"],
	["(and (>= tag 5) childValid)", "false"],
	["(and local (<= tag 3))", "false"],
	["(and negativeZero rawAvailable)", "false"],
	["(and negativeZero rawAvailable)", "rawAvailable"],
	["(or (not negativeZero) rawAvailable)", "true"],
	["(and (= tag 0) slot)", "false"],
	["(and prefixValid childValid)", "prefixValid"],
] as const)
	strictEqual(
		check(treeProof.replace(original, replacement)).split("\n")[1],
		"sat",
		original,
	);
console.log(
	"Evidence traversal preserves arbitrary fields and array positions with null distinct from omission",
);
const digits = observationField("digits").getText();
ok(/^\d$/.test(digits));
const scale = Number(digits);
const schema = read(
	"../../internal/economics/calculator/data-models/calculator.cue",
);
const maxFraction = schema.match(/^#Amount:.*\{1,(\d+)\}/m)?.[1];
ok(maxFraction);
const observationPredicates = new Map<string, string>();
const gatesTemplate = read("Observation.smt2").replace(
	/@(invalid|time|different|missing)\b/g,
	(_, key: string) => {
		const predicate = emit(observationField(key));
		observationPredicates.set(key, predicate);
		return predicate;
	},
);
const currencyScan = read("CurrencyScan.smt2").replace(
	"@currency",
	gatesTemplate.slice(
		gatesTemplate.indexOf("(define-fun mismatch"),
		gatesTemplate.indexOf("(define-fun aligned"),
	),
);
strictEqual(check(currencyScan), "unsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(select values cursor)", "(select values 0)"],
	["(distinct current currency)", "false"],
	["(ite prefixMismatch first", "(ite prefixMismatch cursor"],
	["(ite prefixMismatch visits", "(ite prefixMismatch (+ visits 1)"],
	["(ite mismatch cursor", "(ite mismatch 0"],
	["(and allPriorMatch", "(and true"],
] as const)
	strictEqual(
		check(currencyScan.replace(from, to)).split("\n")[0],
		"sat",
		from,
	);
console.log(
	"Currency admission stops at the first mismatch across all offer prefixes",
);
function observationPrefix(path: string, name: string, source: string) {
	const fn = parse(read(path)).statements.find(
		(n) => ts.isFunctionDeclaration(n) && n.name?.text === name,
	);
	ok(fn && ts.isFunctionDeclaration(fn) && fn.body);
	for (const [index, pattern] of parse(source).statements.entries()) {
		const node = fn.body.statements[index];
		ok(node);
		bind(pattern, node, new Map());
	}
}
observationPrefix(
	"check-observation.mts",
	"certify",
	`
const certificate=Number.isSafeInteger(input.revision)&&input.revision>0&&Number.isSafeInteger(input.expires)
 ?certifyNetwork(input,currency)
 :{pricing:0,rejection:{name:"RangeError",message:"invalid routing revision or expiration",},};`,
);
observationPrefix(
	"../../internal/economics/routing/model/quote.mts",
	"certifyPrices",
	`
let network:Network;let request:ComparisonRequest;
try{
 network=structuredClone(parseNetwork(input.network));
 request=parseComparisonRequest(input.pricing);
}catch(error){
 if(!(error instanceof TypeError)||error.name!=="CueConstraintError"||!("definition" in error))throw error;
 return {pricing:0,rejection:{name:error.name,definition:error.definition,message:error.message,},};
}
const invalid=(message:string)=>({pricing:0,rejection:{name:"RangeError",message}}) as const;
if(request.at!==network.now||request.offers.some((o)=>o.currency!==currency))
 return invalid("inconsistent quote time or currency");
if(request.budget!==undefined){
 const {numerator,scale}=fraction(request.budget);
 if(numerator!==BigInt(network.budgetMicros)*scale)return invalid("inconsistent budget");
}
if(request.offers.length!==network.resources.length)return invalid("price every reservation");
const certificate=certifyComparison(request);`,
);
const verdictTemplate = read("ObservationVerdict.smt2");
const expandVerdict = (template: string) =>
	template.replace(/@(invalid|time|missing)\b/g, (_, key: string) => {
		const predicate = observationPredicates.get(key);
		ok(predicate);
		return predicate;
	});
const examples = Array.from(
	{ length: 8 },
	(_, n) => `(push)(assert (= runtime ${n}))(check-sat)(pop)`,
).join("\n");
export const observationContexts: string[] = [];
for (let places = 0; places <= Number(maxFraction); places++) {
	const align = Math.max(places, scale);
	const problem = gatesTemplate
		.replaceAll("@alignLeft", String(10n ** BigInt(align - places)))
		.replaceAll("@alignRight", String(10n ** BigInt(align - scale)))
		.replaceAll("@decimal", String(10n ** BigInt(places)));
	strictEqual(check(problem), "sat\nunsat\nsat\nsat\nsat");
	const prefix = problem.split("(check-sat)")[0];
	ok(prefix);
	const verdict = (template: string) =>
		prefix +
		expandVerdict(template).replace("@decimal", String(10n ** BigInt(places)));
	strictEqual(
		check(verdict(verdictTemplate) + examples),
		"unsat" + "\nsat".repeat(8),
		String(places),
	);
	if (places === scale) {
		for (const [from, to] of [
			["(ite networkError 2", "(ite pricingError 2"],
			["(ite pricingError 3", "(ite pricingError 4"],
			["(or @time mismatch)", "mismatch"],
			["(compare aligned cap)", "0"],
			["(ite @missing 6", "(ite @missing 5"],
			["(ite quoteError 7", "(ite quoteError 0"],
			["(ite @invalid 1", "(ite @invalid 2"],
		] as const) {
			strictEqual(
				check(verdict(verdictTemplate.replace(from, to))),
				"sat",
				from,
			);
		}
	}
	const symbols = new Set(
		Array.from(
			prefix.matchAll(/\((?:declare-const|define-fun) (\w+)/g),
			(m) => m[1],
		),
	);
	observationContexts.push(
		prefix
			.replace("(set-logic QF_LIA)", "")
			.replace(/\b\w+\b/g, (k) => (symbols.has(k) ? `wire_${k}` : k)),
	);
	if (places === scale) {
		for (const [from, to] of [
			["(distinct quoteTime seenAt)", "false"],
			["(distinct current currency)", "false"],
			["(distinct resources offers)", "false"],
			["(< revision 1)", "false"],
			["(* micros 1)", "(* micros 10)"],
			["(or prefixMismatch", "(or false"],
		] as const)
			strictEqual(check(problem.replace(from, to)).split("\n")[1], "sat", from);
	}
}
console.log(
	"Observation admission and first failure agree at every decimal budget scale",
);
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
const gate = staleGate();
const expiry = read("ResourceExpiry.smt2")
	.replace("; compiled", `${shorten}\n${invalid}`)
	.replace("@gate", gate)
	.replaceAll("@premise", premise);
strictEqual(
	check(expiry),
	"unsat\nsat\nunsat\nsat\nsat\nsat\nsat\nsat\nunsat\nsat\nsat\nsat",
);
for (const [from, to] of [
	["(until next)", "(until until)"],
	["(staleInput stale)", "(staleInput staleInput)"],
	["(<= 1 length 4294967295)", "(<= 1 length 4294967294)"],
	["(< second next)", "(<= second next)"],
	["(<= (- second probeTime) maxAge)", "(< (- second probeTime) maxAge)"],
] as const)
	strictEqual(check(expiry.replaceAll(from, to)).split("\n")[8], "sat", from);
for (const [from, to] of [
	[gate, "(> emitted 1)"],
	["(+ count 1) count)", "count count)"],
	["(+ count 1) count)", "(+ count 1) 0)"],
	[bound, "(+ time maxAge)"],
	[stale, "false"],
	["(or staleInput (invalid (stamp size)))", "(invalid (stamp size))"],
	["(ite (< next until) size witness)", "witness"],
] as const)
	strictEqual(check(expiry.replaceAll(from, to)).split("\n")[2], "sat", from);
console.log(
	"Compiled observation expiry and stale scan establish the dispatch premises",
);
const predecessor = observationField("predecessor").getText();
const completion = observationField("completion").getText();
ok(predecessor === "tail" || predecessor === "Promise.resolve()");
ok(completion === "result" || completion === "tail");
function recovers(field: string) {
	const handler = observationField(field);
	if (handler.getText() === "undefined")
		return field === "successReaction" ? "true" : "false";
	ok(
		ts.isArrowFunction(handler) &&
			handler.parameters.length === 0 &&
			handler.body.getText() === "undefined" &&
			!handler.modifiers,
	);
	return "true";
}
const queue = read("Queue.smt2")
	.replace("@predecessor", predecessor === "tail" ? "(- index 1)" : "0")
	.replace("@completion", completion === "result" ? "finished" : "received")
	.replace("@success", recovers("successReaction"))
	.replace("@failure", recovers("failureReaction"));
strictEqual(
	check(queue),
	"unsat\nsat\nunsat\nunsat\nsat\nsat\nsat\nsat\nunsat\nsat\nsat\nsat",
);
for (const [from, to] of [
	["(- waiting s)", "(- received s)"],
	["(- waiting f)", "0"],
	["(- waiting r)", "0"],
	["(or begin finish release)", "(or begin finish)"],
	["(ite rejected true true)", "(ite rejected false true)"],
	["(- index 1)", "index"],
] as const)
	strictEqual(check(queue.replace(from, to)).split("\n")[8], "sat", from);
const queuePrefix = queue.split("(push)(assert (and begin rejected")[0];
ok(queuePrefix);
for (const witness of [
	"(and (> newSignals 9007199254740991) begin rejected (startAt extended))",
	"(and (> newSignals 0) release rejected (releaseAt extended))",
	"(and (> index received) (startAt extended) (> newSignals 1))",
	"(and finish (> newSignals 0) (= index (+ received 1)) (not (startAt extended)))",
])
	strictEqual(
		check(`${queuePrefix}(assert ${witness})(check-sat)`),
		"unsat\nsat\nunsat\nunsat\nsat",
		witness,
	);
for (const [from, to] of [
	["(- index 1)", "0"],
	["(+ received newSignals)", "received"],
	["(<= index n)", "(= index n)"],
	["(startAt extended)", "false"],
	["(releaseAt extended)", "false"],
	["(= index (+ received 1))", "(<= index extended)"],
	["(< released finished)", "(< released received)"],
	["(ite rejected true true)", "(ite rejected false true)"],
	["(ite rejected true true)", "(ite rejected true false)"],
] as const)
	strictEqual(check(queue.replace(from, to)).split("\n")[2], "sat", from);
console.log(
	"Sequential admission, rejection recovery and decreasing work to each queued position proved",
);
const queueEnd = queue.indexOf("(declare-const waiting");
ok(queueEnd > 0);
const cloneExpression = observationField("clone").getText();
const callbackValue = observationField("argument").getText();
const returnedPromise = observationField("promise").getText();
ok(cloneExpression === "structuredClone(input)" || cloneExpression === "input");
ok(callbackValue === "signal" || callbackValue === "input");
ok(returnedPromise === "result" || returnedPromise === "tail");
const queuePayload =
	queue.slice(0, queueEnd).replace("QF_LIA", "QF_AUFLIA") +
	read("QueuePayload.smt2")
		.replace("@clone", cloneExpression === "input" ? "callerNow" : "snapshot")
		.replace(
			"@argument",
			callbackValue === "signal" ? "(select closures index)" : "callerNow",
		)
		.replace(
			"@promise",
			returnedPromise === "result" ? "allocated" : "received",
		);
const priorAnswers = "unsat\nsat\nunsat\nunsat" + "\nsat".repeat(4);
strictEqual(check(queuePayload), priorAnswers + "\nunsat" + "\nsat".repeat(5));
for (const [from, to] of [
	[
		"(store closures allocated snapshot)",
		"(store closures allocated callerNow)",
	],
	["(store closures allocated snapshot)", "(store closures received snapshot)"],
	[
		"(store promises allocated allocated)",
		"(store promises allocated received)",
	],
	["argument () Int (select closures index)", "argument () Int callerNow"],
	[
		"argument () Int (select closures index)",
		"argument () Int (select closures received)",
	],
	["(=> failedClone (= event 0))", "true"],
	["delivered () Int (+ finished 1)", "delivered () Int received"],
	["(- index 1)", "0"],
] as const) {
	ok(queuePayload.includes(from), from);
	strictEqual(
		check(queuePayload.replace(from, to)).split("\n")[8],
		"sat",
		from,
	);
}
console.log(
	"Every successful enqueue owns its cloned observation and its own completion promise",
);
const fields = observationField("payload");
ok(ts.isObjectLiteralExpression(fields));
const projection = new Map<string, string>();
const terms = new Map(
	Object.entries({
		fleetId: "fleetId",
		revision: "revisionNumber",
		validUntil: "validUntil",
		currency: "currencyId",
		network: "quoted",
		plan: "winner",
		fleet: "fleet",
	}),
);
for (const field of fields.properties) {
	ok(ts.isShorthandPropertyAssignment(field) || ts.isPropertyAssignment(field));
	const key = field.name.getText();
	ok(!projection.has(key));
	const expression = ts.isShorthandPropertyAssignment(field)
		? key
		: field.initializer.getText();
	const term = terms.get(expression);
	ok(term, expression);
	projection.set(key, term);
}
const present = observationField("hasFleet").getText();
ok(present === "fleet" || present === "!fleet");
projection.set("present", present === "fleet" ? "supplied" : "(not supplied)");
const authorization = terms.get(observationField("authorization").getText());
ok(authorization);
ok(!projection.has("fleet"));
projection.set("fleet", authorization);
strictEqual(projection.size, 8);
function checkProjection(fault?: string) {
	return check(projectAction(fault));
}
function projectAction(fault?: string) {
	return read("ActionEvidence.smt2").replace(/@(\w+)/g, (_, key: string) => {
		const term = projection.get(key);
		ok(term, key);
		if (fault === key) return key === "present" ? "false" : "0";
		return term;
	});
}
strictEqual(checkProjection(), "sat\nunsat\nsat\nsat\nsat");
for (const field of projection.keys())
	strictEqual(checkProjection(field).split("\n")[1], "sat", field);
console.log(
	"Reservation binds the emitted route action including fleet and quoted network",
);

const reported = observationField("reported").getText();
ok(reported === "outcome" || reported === "receipt.outcome");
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
const mailbox = read("Mailbox.smt2")
	.replace("@reported", reported === "outcome" ? "result" : "laterOutcome")
	.replace("; guards", definitions.join("\n"));
strictEqual(check(mailbox), "sat\nunsat");
strictEqual(
	check(mailbox.replace("(and (not held) encodable)", "(not held)")),
	"sat\nsat",
);
strictEqual(
	check(
		mailbox.replace(
			"reportedOutcome () Int result",
			"reportedOutcome () Int laterOutcome",
		),
	),
	"sat\nsat",
);
for (const guard of definitions) {
	strictEqual(
		check(mailbox.replace(guard, guard.replace(/\) Bool .*$/, ") Bool true)"))),
		"sat\nsat",
		guard,
	);
}
for (const [from, to] of [
	["(distinct result 3)", "(distinct result 1)"],
	["(distinct result 3)", "false"],
	["(not matchesEvidence)", "false"],
	["(not matchesRevision)", "false"],
] as const) {
	ok(mailbox.includes(from));
	strictEqual(check(mailbox.replace(from, to)), "sat\nsat", from);
}
const journal = read("Journal.smt2");
const boundary = journal.lastIndexOf("(assert (not (and");
ok(boundary > 0);
const cardinality =
	journal.slice(0, boundary) + read("JournalCardinality.smt2");
strictEqual(check(cardinality), "unsat\nsat\nunsat\nunsat\nunsat\nsat\nsat");
for (const [from, to, index] of [
	["(store issued incoming true)", "(store issued revision true)", 3],
	["(store settled incoming true)", "settled", 3],
	["(<= incoming n)", "(< incoming n)", 3],
	["(>= end incoming)", "true", 4],
] as const)
	strictEqual(
		check(cardinality.replace(from, to)).split("\n")[index],
		"sat",
		from,
	);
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
for (const claim of [
	"(and (not mismatch) submitted (not committed) (distinct result laterOutcome))",
	"(and (= result 3) (not matchesRevision) matchesEvidence mismatch)",
	"(and (= result 3) matchesRevision (not matchesEvidence) mismatch)",
	"(and (= result 4) matchesRevision matchesEvidence mismatch)",
	"(and confirmed success (not committed))",
	"(and confirmed (not success) (not committed))",
])
	strictEqual(
		check(`${gates}(assert (and dispatch returned ${claim}))(check-sat)`),
		"sat",
		claim,
	);
const writerGuard = holes.get("$writer");
ok(writerGuard && ts.isBinaryExpression(writerGuard));
const demandScan = writerGuard.left;
ok(ts.isCallExpression(demandScan));
const [writerPredicate] = demandScan.arguments;
ok(writerPredicate && ts.isArrowFunction(writerPredicate));
strictEqual(writerPredicate.body.getText(), "d.writer");
const routingSchema = read(
	"../../internal/economics/routing/data-models/routing.cue",
);
ok(/^#Key:\s+string & !=""$/m.test(routingSchema));
ok(/^\s*writer\?:\s+#Key$/m.test(routingSchema));
ok(/^\s*demands:\s+\[#Demand, \.\.\.#Demand\]$/m.test(routingSchema));
const writerProof =
	gates + read("WriterScan.smt2").replace("@truthy", "(> currentLength 0)");
strictEqual(check(writerProof), "unsat" + "\nsat".repeat(5));
for (const [from, to] of [
	["(> currentLength 0)", "(> currentLength 1)"],
	["(and (= priorWriter (- 1)) truthy)", "truthy"],
	["(distinct located (- 1))", "(= located 0)"],
	["(= demandCount 1)", "(>= demandCount 1)"],
	["(or reject stale writerBlock veto)", "(or reject stale veto)"],
	["(or reject stale writerBlock veto)", "(or reject stale writerBlock)"],
	["(and reserve accepted)", "accepted"],
	["(or (= currentLength (- 1)) (> currentLength 0))", "true"],
] as const) {
	ok(writerProof.includes(from), from);
	strictEqual(check(writerProof.replace(from, to)).split("\n")[0], "sat", from);
}
console.log(
	"Any writer in a demand prefix requires a single fenced and admitted destination before dispatch",
);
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
const previousPlan = read(
	"../../internal/economics/routing/model/BudgetRoute.smt2",
).split("(push)")[0];
ok(previousPlan?.includes("(possible currentBudget)"));
const budgetDispatch = [
	dispatchContext,
	previousPlan,
	read("BudgetDispatch.smt2"),
].join("\n");
strictEqual(check(budgetDispatch), "unsat" + "\nsat".repeat(7));
for (const [from, to] of [
	["(= answer successCode)", "found"],
	["(and (not staleInput) (= answer successCode))", "(= answer successCode)"],
	["(and reserved (not expired))", "reserved"],
	["(and reserve accepted)", "reserve"],
	["(and ready accepted fresh committed", "(and ready accepted fresh"],
	["(or reject stale writerBlock veto)", "(or reject stale veto)"],
	[
		"(<= 0 previousBudget currentBudget)",
		"(<= 0 currentBudget previousBudget)",
	],
	["(and found (le f rival) (<= (value chosen) (value f)))", "found"],
] as const) {
	ok(budgetDispatch.includes(from), from);
	strictEqual(
		check(budgetDispatch.replace(from, to)).split("\n")[0],
		"sat",
		from,
	);
}
console.log(
	"A retained feasible rank under a relaxed cap gives the exact actor reservation, dispatch and application gates",
);
const journalTrace = [
	gates,
	read("JournalPort.smt2"),
	read("JournalDispatch.smt2"),
].join("\n");
strictEqual(check(journalTrace), `sat\nunsat${"\nsat".repeat(6)}`);
for (const [from, to] of [
	["(and observe issue) 2 1", "false 2 1"],
	["(> r (rev s))", "(>= r (rev s))"],
	["(>= t (stamp s))", "true"],
	["(distinct (phase s) 2)", "true"],
	["(and wrote acknowledgeFirst)", "acknowledgeFirst"],
	["(and released acknowledgeLast)", "acknowledgeLast"],
	["(and finish deliverLast)", "finish"],
	["(and (not expired) success)", "success"],
	["(ite (ite observe issue ok) e 0)", "0"],
	[
		"(advance stored false false revision observed evidence",
		"(advance stored false false revision observed 0",
	],
] as const)
	strictEqual(
		check(journalTrace.replace(from, to)).split("\n")[1],
		"sat",
		from,
	);
const issueStep = journalTrace.slice(0, journalTrace.indexOf("(check-sat)"));
ok(issueStep.includes("(define-fun issued"));
const race =
	issueStep.replace(
		"(assert (= committed (and released acknowledgeLast)))",
		"",
	) + read("JournalRaces.smt2");
strictEqual(check(race), "sat\nunsat\nsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(= e (token s))", "true"],
	["(= r (rev s))", "true"],
	["(distinct (phase s) 2)", "true"],
	["(> r (rev s))", "(>= r (rev s))"],
	["(ite wins verdict firstResult)", "verdict"],
	["(or consumed wins)", "wins"],
	["(advance competing false", "(advance stored false"],
	["(ite outcome 3 1)", "3"],
	["(and actorWon acknowledgeLast)", "(and released acknowledgeLast)"],
] as const)
	strictEqual(check(race.replace(from, to)).split("\n")[1], "sat", from);
const once = issueStep + read("JournalOnce.smt2");
strictEqual(check(once), "unsat\nsat\nunsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(> r (rev s))", "(>= r (rev s))"],
	["(= r (rev s))", "true"],
	["(and wrote acknowledgeFirst)", "acknowledgeFirst"],
	["(and wrote reserve)", "false"],
	["(counted dispatch)", "(* 2 (counted dispatch))"],
	["(>= (rev s) tracked)", "true"],
	["(ite (ite observe issue ok) e 0)", "0"],
] as const)
	strictEqual(check(once.replace(from, to)).split("\n")[2], "sat", from);
console.log(
	"At most one actor dispatch per scoped revision across retries, lost acknowledgements and settlement races",
);
const timeCheck = holes.get("$valid");
ok(timeCheck);
const resumedClock = emit(timeCheck);
const delayed =
	dispatchContext.replaceAll(/\bprior\b/g, "solverPrior") +
	read("JournalPort.smt2") +
	read("JournalDispatch.smt2").split("(check-sat)")[0] +
	read("JournalDelay.smt2").replace(
		"@clock",
		resumedClock.replaceAll(/\buntil\b/g, "savedUntil"),
	);
strictEqual(check(delayed), "unsat\nsat\nunsat\nsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(> r (rev s))", "(>= r (rev s))"],
	["(and wrote acknowledgeFirst)", "acknowledgeFirst"],
	["(and waiting release)", "release"],
	["(and resume (delayedValid validNow savedFirst now))", "resume"],
	["(ite schedule evidence savedEvidence)", "savedEvidence"],
	["(ite schedule until savedUntil)", "savedUntil"],
	["(and waiting (not resume))", "waiting"],
	["(+ calls (count invoke))", "(+ calls (* 2 (count invoke)))"],
	["(>= (rev s) tracked)", "true"],
	["(and (not staleInput) (= answer successCode))", "(= answer successCode)"],
	["(= answer successCode)", "found"],
] as const)
	strictEqual(check(delayed.replace(from, to)).split("\n")[2], "sat", from);
console.log(
	"A delayed dispatch consumes one acknowledged reservation across arbitrary intervening journal writes",
);

const savedContext = delayed.split("(push)(assert (not (invariant (row")[0];
ok(
	savedContext?.includes("(define-fun liveCall") &&
		!savedContext.includes("(check-sat)"),
);
const snapshot = savedContext + read("JournalSnapshot.smt2");
strictEqual(check(snapshot), "sat\nunsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(ite schedule capture saved)", "capture"],
	["(snapshot evidence", "(snapshot revision"],
	[
		"(value chosen) (value rival) (feasible rank exact)",
		"(value rival) (value chosen) (feasible rank exact)",
	],
	["(le f rival) (<= (value chosen) (value f))", "true"],
	["(= answer successCode)", "found"],
	["(<= until cutoff)", "true"],
	["(and resume (delayedValid validNow savedFirst now))", "resume"],
	[
		"first until probeTime maxAge expires",
		"first until probeTime maxAge first",
	],
] as const)
	strictEqual(check(snapshot.replace(from, to)).split("\n")[1], "sat", from);
console.log(
	"Resumed calls preserve the original optimum, evidence, writer approval and sample freshness across intervening journal changes",
);
const projectionSource = projectAction().split("(define-fun accepted")[0];
ok(projectionSource);
ok(projectionSource.includes("(define-fun reserved"));
const payloadContext = projectionSource
	.replace("(set-logic ALL)", "")
	.replaceAll(/\brevision\b/g, "payloadRevision")
	.replaceAll(/\bexpires\b/g, "payloadExpiry")
	.replaceAll(/\bfleet\b/g, "fleetData")
	.replaceAll(/\breserved\b/g, "actionPayload");
const selectors = new Map(
	Object.entries({
		fleetId: "scope",
		revisionNumber: "payloadRevision",
		validUntil: "payloadExpiry",
		currencyId: "currency",
		quoted: "network",
		winner: "plan",
	}),
);
let writes = "vacant";
for (const [key, term] of projection) {
	if (key === "present" || key === "fleet") continue;
	const selector = selectors.get(term);
	ok(selector, term);
	writes = `(store ${writes} k_${key} (included (${selector} p)))`;
}
const ticketFields = read("TicketFields.smt2").replace("@writes", writes);
const identity = [
	"(set-logic ALL)",
	payloadContext,
	ticketFields,
	read("TicketIdentity.smt2"),
].join("\n");
strictEqual(check(identity), "unsat" + "\nsat".repeat(4));
for (const key of projection.keys()) {
	if (key === "present") continue;
	const readKey = `(select m k_${key})`;
	ok(identity.includes(readKey));
	strictEqual(
		check(identity.replace(readKey, "omitted")).split("\n")[0],
		"sat",
		key,
	);
}
console.log(
	"Named ticket fields recover the emitted payload and distinguish all different actions",
);
const snapshotStart = snapshot.indexOf("(check-sat)");
ok(snapshotStart > 0);
const delivery = [
	snapshot.slice(0, snapshotStart),
	payloadContext,
	ticketFields,
	read("DelayPayload.smt2"),
].join("\n");
strictEqual(check(delivery), "unsat" + "\nsat".repeat(5));
for (const [from, to] of [
	["(= revisionNumber revision)", "true"],
	["(= validUntil until)", "true"],
	["(= supplied fleet)", "true"],
	["(= (ticketFields evidence) (encoded actionPayload))", "true"],
	["(= p (decoded ticket))", "true"],
	["(ite schedule actionPayload suspended)", "actionPayload"],
	["(ite schedule evidence savedEvidence)", "evidence"],
	["(ite schedule until savedUntil)", "until"],
	["(= e (issuedEvidence s))", "true"],
	["(and resume (delayedValid validNow savedFirst now))", "resume"],
	["(= (token s) e)", "true"],
] as const) {
	ok(delivery.includes(from), from);
	strictEqual(check(delivery.replace(from, to)).split("\n")[0], "sat", from);
}
console.log(
	"Suspended actions preserve the reserved payload and original objective through arbitrary journal interference",
);

const payloadStart = delivery.indexOf(
	"(push)",
	delivery.indexOf("(define-fun pendingUntil"),
);
ok(payloadStart > 0);
const pathRetention =
	delivery.slice(0, payloadStart) + read("PathRetention.smt2");
strictEqual(check(pathRetention), "unsat" + "\nsat".repeat(5));
for (const [from, to] of [
	["(ite schedule quoted originalNetwork)", "quoted"],
	["(ite schedule winner originalPlan)", "winner"],
	["(ite schedule actionPayload suspended)", "actionPayload"],
	["(ite schedule evidence savedEvidence)", "evidence"],
	["(= (ticketFields evidence) (encoded actionPayload))", "true"],
	["(content (select m k_network))", "(content (select m k_plan))"],
	["(content (select m k_plan))", "(content (select m k_network))"],
	[
		"(pathAt (network suspended) (plan suspended))",
		"(pathAt quoted (plan suspended))",
	],
	[
		"(pathAt (network suspended) (plan suspended))",
		"(pathAt (network suspended) winner)",
	],
] as const) {
	const step = pathRetention.slice(0, pathRetention.indexOf("(check-sat)"));
	ok(step.includes(from), from);
	strictEqual(check(step.replace(from, to) + "(check-sat)"), "sat", from);
}
console.log(
	"A suspended route retains the original path selection even after a later observation reorders its paths",
);
const ownership = delivery.slice(0, payloadStart) + read("DelayOwnership.smt2");
strictEqual(check(ownership), "unsat\nunsat" + "\nsat".repeat(6));
for (const [from, to] of [
	["(or settledBefore intervened)", "intervened"],
	["(or settledBefore intervened)", "settledBefore"],
	[
		"(and liveCall (or settledBefore intervened))",
		"(or settledBefore intervened)",
	],
	["(= incomingEvidence savedEvidence)", "true"],
	["(= incoming tracked)", "true"],
	["(ite schedule observed initialTime)", "initialTime"],
	["(ite schedule (position stored) initialPosition)", "initialPosition"],
	["(= e (token s))", "true"],
	["(distinct (phase s) 2)", "true"],
	["(> r (rev s))", "(>= r (rev s))"],
	["(ite ok 3 1)", "3"],
] as const) {
	ok(ownership.includes(from), from);
	strictEqual(check(ownership.replace(from, to)).split("\n")[1], "sat", from);
}
console.log(
	"Only an intervening settlement of the reserved evidence can displace a paused dispatch before resumption",
);
const backend = parse(
	read("../../internal/economics/backend-routing/dist/network.js"),
);
const preflight = backend.statements.find(
	(n) => ts.isFunctionDeclaration(n) && n.name?.text === "single",
);
const pathPattern = parse(`function single(network){
 const n=parseNetwork(network);
 if(n.demands.length!==1)throw new RangeError("expected one service");
 for(const p of n.demands[0].paths)
 if($mismatch)throw new RangeError("path must end at its named backend");
 return n;
}`).statements[0];
ok(preflight && pathPattern);
const pathTerms = new Map<string, ts.Node>();
bind(pathPattern, preflight, pathTerms);
const condition = pathTerms.get("$mismatch");
ok(condition && ts.isBinaryExpression(condition));
strictEqual(condition.left.getText(), "p.hops.at(-1)");
strictEqual(condition.right.getText(), "p.id");
strictEqual(condition.operatorToken.getText(), "!==");
const checkFleet = holes.get("$veto");
ok(checkFleet);
strictEqual(emit(checkFleet), "(and fleet (or (not single) (not admitted)))");
const pathProof =
	gates +
	read("FleetPaths.smt2").replace(
		"@mismatch",
		"(distinct (select ends scanned) (select names scanned))",
	);
strictEqual(check(pathProof), "unsat\nunsat\nsat\nsat\nsat\nsat");
for (const [from, to, index] of [
	["(distinct (select ends scanned) (select names scanned))", "false", 0],
	["(< mismatchAt scanned) mismatched", "false mismatched", 0],
	["(not pathsNamed)", "pathsNamed", 1],
	["(not writerBlock)", "true", 1],
	["fleet single (not pathsNamed)", "fleet (not pathsNamed)", 1],
	[
		"(not pathFailure) (and (not held) encodable)",
		"(and (not held) encodable)",
		1,
	],
] as const)
	strictEqual(
		check(pathProof.replace(from, to)).split("\n")[index],
		"sat",
		from,
	);
console.log(
	"Every fleet path is checked before reservation and a mismatched backend rejects without writing",
);
const receiptProof = issueStep + read("ActorCompletion.smt2");
strictEqual(check(receiptProof), `unsat${"\nsat".repeat(14)}`);
for (const [from, to] of [
	["(ite accepted reason lostInitial)", "reason"],
	["(ite committed lapsed lostSettlement)", "lapsed"],
	["(ite reject (onHold subOptimal)", "(ite stale (onHold subOptimal)"],
	["(ite pathFailure invalidPath", "(ite pathFailure invalidEvidence"],
	["(ite (not returned) noReceipt", "(ite mismatch noReceipt"],
	["(ite submitted awaiting", "(ite success awaiting"],
	["(ite (= reportedOutcome 1) successAck refusalAck)", "successAck"],
	["(ite (not committed) lostSettlement", "(ite (not released) lostSettlement"],
	["(ite reserved 2 1)", "1"],
	["(ite finish 2 1)", "2"],
] as const)
	strictEqual(
		check(receiptProof.replace(from, to)).split("\n")[0],
		"sat",
		from,
	);
console.log(
	"All fourteen mailbox completion classes agree with the issued and committed journal trace",
);
const faults = issueStep + read("ActorInterrupt.smt2");
strictEqual(check(faults), `unsat${"\nsat".repeat(7)}`);
for (const [from, to] of [
	["(and entered (not reject))", "entered"],
	["(not clockFault)", "true"],
	["(not malformed)", "true"],
	["(and reached reserved)", "reserved"],
	["(ite reached stored prior)", "stored"],
	[
		"(and secondRead clockTwo (not expired) copied)",
		"(and secondRead clockTwo (not expired))",
	],
	["(and secondRead clockTwo (or expired", "(and secondRead (or expired"],
	["(and copied returned", "(and returned"],
	["(and settleAttempt deliverLast)", "settleAttempt"],
	["(and (not expired) success)", "false"],
] as const)
	strictEqual(check(faults.replace(from, to)).split("\n")[0], "sat", from);
console.log(
	"Actor exceptions before reservation leave the journal untouched and later clock or clone faults retain the pending receipt",
);
const encodingPrefix = treeProof.split("(check-sat)")[0];
ok(encodingPrefix);
ok(
	encodingPrefix.includes("(define-fun nextMap") &&
		encodingPrefix.startsWith("(set-logic ALL)"),
);
const encodingBody = read("JournalEncoding.smt2");
const siblings = encodingBody.match(
	/\(define-fun siblingsValid \(\) Bool (.+)\)/,
)?.[1];
const step = encodingBody.match(
	/\(define-fun nextInvalid \(\) Int\s+(.+)\)/,
)?.[1];
ok(siblings && step);
const slotStep = read("EvidenceSlots.smt2").split("(push)")[0];
ok(slotStep?.includes("(define-fun keysAfter"));
const slotPrefix =
	`
(declare-const priorSize Int)
(declare-const priorGaps Int)
(assert (<= 0 priorGaps priorSize))
(define-fun priorKeys () Int (+ (- priorSize priorGaps) extra))
` +
	slotStep.replace(
		/\b(size|gaps|keys)\b/g,
		(name) => "prior" + name.charAt(0).toUpperCase() + name.slice(1),
	);
const nested =
	encodingPrefix +
	slotPrefix +
	read("EvidenceForest.smt2")
		.replace("@siblings", siblings)
		.replace("@step", step);
strictEqual(check(nested), "sat\nunsat" + "\nsat".repeat(8));
for (const [from, to] of [
	["(ite legalChild (- 1) fieldIndex)", "(- 1)"],
	["(= firstInvalid (- 1))", "true"],
	["(+ start prefixLength 1)", "(+ start prefixLength)"],
	["(+ prefixLength 1 childFirst)", "childFirst"],
	["(and prefixValid legalChild)", "legalChild"],
	["(and prefixValid childValid)", "prefixValid"],
	["(=> negativeZero rawAvailable)", "true"],
	["(= childValid passed)", "true"],
	["(= gaps holesAfter)", "true"],
	["(+ priorKeys (ite occupied 1 0))", "(+ priorKeys 1)"],
	["(slotMissing readTag true)", "false"],
	["(and previousPass (not", "(and true (not"],
	["(ite occupied valueTag 0)", "valueTag"],
	["(and (>= tag 5) childValid)", "false"],
] as const) {
	ok(nested.includes(from), from);
	strictEqual(check(nested.replace(from, to)).split("\n")[1], "sat", from);
}
console.log(
	"Nested evidence and preorder journal replay agree on the first failing field across arbitrary forests",
);

const encodingTrace = [
	issueStep,
	encodingPrefix
		.replace("(set-logic ALL)", "")
		.replace(/\baccepted\b/g, "fieldAccepted"),
	read("JournalEncoding.smt2"),
].join("\n");
strictEqual(check(encodingTrace), `sat\nunsat${"\nsat".repeat(10)}`);
for (const [from, to] of [
	["(ite legalChild (- 1) fieldIndex)", "(- 1)"],
	["(ite legalChild (- 1) fieldIndex)", "fieldIndex"],
	["fieldIndex) firstInvalid)", "fieldIndex) fieldIndex)"],
	["(firstFailure firstInvalid fieldIndex)", "true"],
	["(= firstInvalid (- 1))", "(<= firstInvalid 0)"],
	["(and expected (=> negativeZero rawAvailable))", "expected"],
	[
		"(and runtimeWritesJson siblingsValid legalChild)",
		"(and siblingsValid legalChild)",
	],
	[
		"(and runtimeWritesJson siblingsValid legalChild)",
		"(and runtimeWritesJson legalChild)",
	],
	[
		"(and runtimeWritesJson siblingsValid legalChild)",
		"(and runtimeWritesJson siblingsValid)",
	],
	["siblingsValid legalChild", "siblingsValid fieldAccepted"],
	["(and (not held) encodable)", "(not held)"],
	["(store decoded key roundTrip)", "(store decoded probe roundTrip)"],
	["(or slot (distinct tag 0))", "true"],
	["(and wrote acknowledgeFirst)", "wrote"],
	["(and (or held reserve) deliverFirst)", "deliverFirst"],
] as const)
	strictEqual(
		check(encodingTrace.replace(from, to)).split("\n")[1],
		"sat",
		from,
	);
console.log(
	"Compiled evidence validation and encoding failure compose with journal reservation, lost acknowledgements and dispatch",
);
const capacityTrace =
	encodingTrace.split("(check-sat)")[0] + read("EncodingCapacity.smt2");
strictEqual(check(capacityTrace), "unsat" + "\nsat".repeat(4));
for (const [from, to] of [
	["(ite (and observe issue) 2 1)", "1"],
	["(ite (and observe issue) 2 1)", "2"],
	["(> r (rev s))", "(>= r (rev s))"],
	["(>= t (stamp s))", "(> t (stamp s))"],
	["(distinct (phase s) 2)", "true"],
	["(and (or held reserve) deliverFirst)", "(or held reserve)"],
	["(and wrote acknowledgeFirst)", "wrote"],
	["(and reserved (not expired))", "reserved"],
] as const) {
	ok(capacityTrace.includes(from), from);
	strictEqual(
		check(capacityTrace.replace(from, to)).split("\n")[0],
		"sat",
		from + " to " + to,
	);
}
console.log(
	"Encoded reservations need two journal slots and a current revision before acknowledgement can authorize dispatch",
);
const queueStep = queue.split("(push)")[0];
ok(queueStep);
ok(queueStep.includes("(define-fun canRelease"));
const actorHandoff = [
	issueStep,
	read("ActorCompletion.smt2").split("(push)")[0],
	read("ActorInterrupt.smt2").split("(push)")[0],
	queueStep
		.replace("(set-logic QF_LIA)", "")
		.replaceAll(/\breleased\b/g, "queueReleased")
		.replaceAll(/\bfinish\b/g, "queueFinish")
		.replaceAll(/\bstep\b/g, "queueStep"),
	read("ActorHandoff.smt2"),
].join("\n");
strictEqual(check(actorHandoff), "unsat" + "\nsat".repeat(6));
for (const [from, to] of [
	["(ite rejected true true)", "(ite rejected false true)"],
	["(distinct (phase s) 2)", "true"],
	["(> r (rev s))", "(>= r (rev s))"],
	["(>= t (stamp s))", "true"],
	["(and observe issue) 2 1", "false 2 1"],
	["(and reached (not blocked))", "reached"],
	["(and settleAttempt deliverLast)", "deliverLast"],
] as const)
	strictEqual(
		check(actorHandoff.replace(from, to)).split("\n")[0],
		"sat",
		from,
	);
console.log(
	"Both mailbox reactions release their successor while the durable journal preserves pending and completed evidence",
);
const handoffPrefix = actorHandoff.split("(push)")[0];
ok(handoffPrefix?.includes("(define-fun canStartNext"));
const ownershipStart = queuePayload.indexOf("(declare-const snapshots");
const ownershipEnd = queuePayload.indexOf("(assert (and (owned probe)");
ok(ownershipStart > 0 && ownershipEnd > ownershipStart);
const queueOwnership = queuePayload
	.slice(ownershipStart, ownershipEnd)
	.replace("(step received enqueue)", "(queueStep received enqueue)");
const replies = handoffPrefix + queueOwnership + read("QueueReplies.smt2");
strictEqual(check(replies), "unsat" + "\nsat".repeat(6));
for (const [from, to] of [
	["(select promises started)", "received"],
	["(store history destination reply)", "(store history queueReleased reply)"],
	["(ite rejected faultReply", "(ite false faultReply"],
	["(= answer successAck) appliedReply", "(= answer successAck) refusedReply"],
	["(= answer awaiting) pendingReply", "(= answer awaiting) holdReply"],
	["(and called confirmed committed)", "(and called confirmed)"],
	[
		"(and called returned matchesRevision matchesEvidence (= result 3))",
		"(and called returned matchesRevision (= result 3))",
	],
	["(and normal resolved)", "resolved"],
	["(ite rejected true true)", "(ite rejected false true)"],
] as const) {
	ok(replies.includes(from), from);
	strictEqual(check(replies.replace(from, to)).split("\n")[0], "sat", from);
}
console.log(
	"Actor replies settle only their originating promise and preserve the completed prefix",
);
const balanceTrace = handoffPrefix + read("ActorBalance.smt2");
const replyContext = replies.split("(push)")[0];
const effectsStart = balanceTrace.indexOf("(declare-const holds Int)");
const effectsEnd = balanceTrace.indexOf("(assert (balanced prior");
ok(replyContext?.includes("(define-fun replies "));
ok(effectsStart >= 0 && effectsEnd > effectsStart);
const effects =
	replyContext +
	balanceTrace.slice(effectsStart, effectsEnd) +
	read("QueueEffects.smt2");
strictEqual(check(effects), `unsat${"\nsat".repeat(10)}`);
for (const [from, to] of [
	["(ite (= delivered appliedReply) 3 1)", "3"],
	["(ite success 3 1)", "1"],
	["(select replies started)", "(select history started)"],
	["(+ dispatches (unit called))", "(+ dispatches (unit grantWrite))"],
	["(unit (and didFail called))", "(unit didFail)"],
	["(unit (and didFail (not called)))", "0"],
	["(unit (= delivered pendingReply))", "0"],
	[
		"(and settleAttempt deliverLast)",
		"(and settleAttempt deliverLast acknowledgeLast)",
	],
] as const) {
	ok(effects.includes(from));
	strictEqual(check(effects.replace(from, to)).split("\n")[0], "sat", from);
}
console.log(
	"Every completed mailbox prefix accounts for exactly the provider calls behind its replies, including rejected promises",
);
strictEqual(
	check(balanceTrace),
	`unsat${"\nsat".repeat(6)}\nunsat${"\nsat".repeat(5)}`,
);
for (const [from, to] of [
	["(unit lostGrant)", "0"],
	["(unit lateFault)", "0"],
	["(unit agedGrant)", "0"],
	["(unit cloneFault)", "0"],
	["(unit called)", "(unit dispatch)"],
	["(unit called)", "(* 2 (unit called))"],
] as const) {
	ok(balanceTrace.includes(from));
	strictEqual(
		check(balanceTrace.replace(from, to)).split("\n")[7],
		"sat",
		from,
	);
}
for (const [from, to] of [
	["(and sentInitial held wrote)", "(and sentInitial held accepted)"],
	["(and sentInitial issued)", "(and sentInitial issued acknowledgeFirst)"],
	[
		"(and settleAttempt deliverLast)",
		"(and settleAttempt deliverLast acknowledgeLast)",
	],
	["(and settleAttempt deliverLast)", "settleAttempt"],
	["(and sentInitial issued)", "issued"],
	["(unit holdWrite)", "0"],
	["(unit grantWrite)", "0"],
	["(unit closeWrite)", "0"],
	["(<= afterGrants 4503599627370495)", "(< afterGrants 4503599627370495)"],
	["(unit (= (phase s) 2))", "0"],
] as const)
	strictEqual(
		check(balanceTrace.replace(from, to)).split("\n")[0],
		"sat",
		from,
	);
console.log(
	"Durable holds, reservations and settlements account for every actor journal position",
);
const racePart = read("JournalRaces.smt2").split("(check-sat)")[0];
ok(racePart);
ok(handoffPrefix && racePart.includes("(define-fun attempted"));
const interleaving = [
	handoffPrefix
		.replace("(assert (= committed (and released acknowledgeLast)))", "")
		.replaceAll(/\binvariant\b/g, "queueInvariant"),
	racePart.replace(
		"(and finish deliverLast)",
		"(and settleAttempt deliverLast)",
	),
	read("HandoffRaces.smt2"),
].join("\n");
const settlementStart = interleaving.indexOf("(declare-datatype Row");
const settlementEnd = interleaving.indexOf("(push)", settlementStart);
ok(settlementStart > 0 && settlementEnd > settlementStart);
export const settlementContext = interleaving
	.slice(settlementStart, settlementEnd)
	.replaceAll(/\b(issued|prior|answer|enabled)\b/g, "journal_$1");
const tally = read("ActorBalance.smt2").split("(define-fun holdWrite")[0];
ok(tally?.includes("(define-fun balanced"));
const consistency = read("ActorHandoff.smt2").split(
	"(declare-const nextRev",
)[0];
ok(savedContext);
ok(consistency);
ok(consistency.includes("(define-fun consistent"));
const delayBalance =
	savedContext + consistency + tally + read("DelayBalance.smt2");
strictEqual(check(delayBalance), `unsat\nunsat${"\nsat".repeat(6)}`);
for (const [from, to] of [
	["(and granted (not acknowledgeFirst))", "granted"],
	["(and resume (not invoke))", "resume"],
	["(and admit held wrote)", "(and admit held accepted)"],
	["(count (and admit issued))", "(count schedule)"],
	["(count (and (not admit) (distinct prior next)))", "(count (not admit))"],
	["(or schedule (and waiting (not resume)))", "schedule"],
	["(+ calls (count invoke))", "(+ calls (count resume))"],
	["(and waiting release)", "release"],
	["(count q) d", "(count q) 0"],
	["(+ lost stop", "(+ lost 0"],
	["(+ lost stop", "(+ 0 stop"],
] as const)
	strictEqual(
		check(delayBalance.replace(from, to)).split("\n")[1],
		"sat",
		from,
	);
console.log(
	"Each tracked grant is either unacknowledged, waiting, abandoned or invoked across interfering writes",
);
const raceBalance =
	interleaving.slice(0, settlementEnd) + tally + read("ActorRaceBalance.smt2");
strictEqual(check(raceBalance), `unsat\nunsat${"\nsat".repeat(6)}`);
for (const [from, to, index] of [
	[
		"(balanced stored holds (+ grants 1) closes)",
		"(balanced stored holds grants closes)",
		0,
	],
	["(unit otherHold)", "0", 1],
	["(unit otherGrant)", "0", 1],
	["(unit otherClose)", "0", 1],
	["(unit actorWon)", "(unit attempted)", 1],
	["(unit actorWon)", "(unit (and actorWon acknowledgeLast))", 1],
	["(unit (and appended (not nextReserve)))", "0", 1],
	["(unit (and appended nextReserve))", "0", 1],
	["(unit (or otherClose actorWon))", "(unit installed)", 1],
	["(<= grants g1 g3 4503599627370495)", "(< g3 4503599627370495)", 1],
	["(+ (position currentRow) 2)", "(+ (position currentRow) 1)", 1],
] as const)
	strictEqual(
		check(raceBalance.replace(from, to)).split("\n")[index],
		"sat",
		from,
	);
console.log(
	"A competing settlement, actor retry and next reservation preserve journal counts without double settlement",
);
strictEqual(check(interleaving), "unsat" + "\nsat".repeat(7));
for (const [from, to] of [
	[
		"attempted () Bool (and settleAttempt deliverLast)",
		"attempted () Bool deliverLast",
	],
	["(advance competing false", "(advance stored false"],
	["(and actorWon acknowledgeLast)", "(and released acknowledgeLast)"],
	["(ite rejected true true)", "(ite rejected false true)"],
	["(advance lastRow true", "(advance stored true"],
	["(distinct (phase s) 2)", "true"],
	["(>= t (stamp s))", "true"],
	["(> r (rev s))", "(>= r (rev s))"],
] as const) {
	const change = interleaving.replace(from, to);
	ok(change !== interleaving, from);
	strictEqual(check(change).split("\n")[0], "sat", from);
}
console.log(
	"Competing settlements preserve mailbox release, acknowledgement ownership and successor admission",
);
const audit = parse(
	ts.transpileModule(read("check-observation.mts"), {
		compilerOptions: {
			target: ts.ScriptTarget.ESNext,
			module: ts.ModuleKind.ESNext,
		},
	}).outputText,
);
const auditFunction = audit.statements.find(
	(n) => ts.isFunctionDeclaration(n) && n.name?.text === "certify",
);
ok(
	auditFunction &&
		ts.isFunctionDeclaration(auditFunction) &&
		auditFunction.body,
);
for (const [name, pattern] of [
	[
		"valid",
		`const valid=Number.isSafeInteger(at)&&at>=network.now&&at<input.expires&&network.resources.every((r)=>r.observedAt<=at&&at-r.observedAt<=network.maxAge);`,
	],
	[
		"permit",
		`const permit=valid&&authorized&&result.decision.status==="optimal";`,
	],
] as const) {
	const statement = auditFunction.body.statements.find(
		(n) =>
			ts.isVariableStatement(n) &&
			n.declarationList.declarations[0]?.name.getText() === name,
	);
	ok(statement);
	bind(parse(pattern), parse(statement.getText()), new Map());
}
const clockReplay = read("ClockReplay.smt2")
	.replace("@clock", resumedClock)
	.replace("@shorten", shorten);
strictEqual(check(clockReplay), `unsat\nsat\nunsat${"\nsat".repeat(5)}`);
for (const [from, to, index] of [
	["safeTick (<= observed tick)", "true (<= observed tick)", 0],
	["(< tick expires)", "(<= tick expires)", 0],
	["(<= observed tick)", "(< observed tick)", 0],
	["(<= (- tick stamp) maxAge)", "(< (- tick stamp) maxAge)", 2],
	["(and prefix freshNow)", "prefix", 2],
	["(and prefix freshNow)", "freshNow", 2],
	["(current safeTick tick tick next)", "(current safeTick tick tick tick)", 2],
	[bound, "(+ time maxAge)", 2],
] as const)
	strictEqual(
		check(clockReplay.replace(from, to)).split("\n")[index],
		"sat",
		from,
	);
console.log(
	"Fixed-clock audit agrees with both actor reads at every fresh resource prefix",
);

const interruption = read("ActorInterrupt.smt2");
const guardsStart = interruption.indexOf("(define-fun lateFault");
const guardsEnd = interruption.indexOf("(define-fun settleAttempt");
ok(guardsStart > 0 && guardsEnd > guardsStart);
const delayedFaults = interruption
	.slice(guardsStart, guardsEnd)
	.replaceAll(/\bsecondRead\b/g, "resume")
	.replaceAll(/\bexpired\b/g, "delayedExpiry")
	.replaceAll(/\bcalled\b/g, "invoke");
const beforeBalance =
	savedContext +
	consistency +
	tally +
	read("DelayBalance.smt2").split("(push)")[0];
ok(beforeBalance.includes("(define-fun moreCloses"));
const delayFaultProof =
	beforeBalance.replace(
		"(define-fun invoke () Bool (and resume (delayedValid validNow savedFirst now)))",
		`(declare-const clockTwo Bool)
 (declare-const copied Bool)
 (define-fun delayedExpiry () Bool (not (delayedValid validNow savedFirst now)))
 ${delayedFaults}`,
	) + read("DelayFaults.smt2");
strictEqual(check(delayFaultProof), "unsat\nunsat" + "\nsat".repeat(6));
for (const [from, to] of [
	[
		"(and resume clockTwo (not delayedExpiry) copied)",
		"(and resume clockTwo (not delayedExpiry))",
	],
	["(and resume (not clockTwo))", "(not clockTwo)"],
	["(and resume clockTwo delayedExpiry)", "(and resume delayedExpiry)"],
	["(not copied)", "true"],
	["(count cloneFault)", "0"],
	["(count lateFault)", "0"],
	["(count lapsed)", "0"],
	["(count invoke)", "(count resume)"],
	["(and waiting release)", "release"],
	["(and resume (not invoke))", "(and resume delayedExpiry)"],
] as const) {
	ok(delayFaultProof.includes(from), from);
	strictEqual(
		check(delayFaultProof.replace(from, to)).split("\n")[1],
		"sat",
		from,
	);
}
console.log(
	"Delayed grants account separately for interrupted clock reads, expired checks, failed action copies and actual provider calls",
);

const totals = read("DelayTotals.smt2");
const delayTotals = delayFaultProof + totals;
const conservation =
	"unsat\nunsat" + "\nsat".repeat(6) + "\nunsat" + "\nsat".repeat(5);
strictEqual(check(delayTotals), conservation + "\nunsat\nsat\nsat\nsat");
for (const [a, b] of [
	["lateFault", "cloneFault"],
	["lapsed", "lateFault"],
	["noAck", "cloneFault"],
	["invoke", "lapsed"],
] as const) {
	const swapped = totals
		.replace(`(count ${a})`, "@counter")
		.replace(`(count ${b})`, `(count ${a})`)
		.replace("@counter", `(count ${b})`);
	const answers = check(delayFaultProof + swapped).split("\n");
	strictEqual(answers[8], a === "invoke" ? "sat" : "unsat", a);
	strictEqual(answers[14], "sat", a);
}
for (const [from, to] of [
	["(count enqueue)", "(count schedule)"],
	["(count noAck)", "0"],
	["(count lapsed)", "0"],
	["(count cloneFault)", "0"],
	["(count lateFault)", "0"],
	["(count invoke)", "(count resume)"],
	["(count resume)", "0"],
] as const) {
	const mutated = totals.replace(from, to);
	strictEqual(check(delayFaultProof + mutated).split("\n")[8], "sat", from);
}
console.log(
	"Suspended grants and provider outcomes account for every reservation across overlapping revisions",
);
const expiryStart = delayFaultProof.indexOf("(declare-const clocks Int)");
const expiryEnd = delayFaultProof.indexOf(
	"(push)",
	delayFaultProof.indexOf(
		"(stopped abandoned clocks copies lapses)",
		expiryStart,
	),
);
ok(expiryStart > 0 && expiryEnd > expiryStart);
const expiryProof =
	delayFaultProof.slice(0, expiryEnd) + read("DelayExpiry.smt2");
strictEqual(check(expiryProof), "unsat\nunsat\nunsat" + "\nsat".repeat(6));
for (const [from, to] of [
	["(preserved prior waiting savedFirst savedUntil savedEvidence)", "true"],
	["(ite schedule evidence savedEvidence)", "savedEvidence"],
	["(and queued flush)", "flush"],
	["(and send delivered)", "send"],
	["tracked 0 savedToken false", "tracked 0 savedToken true"],
	["tracked 0 savedToken false", "(rev next) 0 (token next) false"],
	["(and closed replied)", "replied"],
	["(ite lapsed savedEvidence savedToken)", "savedToken"],
	["(or lapsed (and queued (not send)))", "lapsed"],
	["(+ attempts (count send))", "(+ attempts (count closed))"],
] as const) {
	ok(expiryProof.includes(from), from);
	strictEqual(check(expiryProof.replace(from, to)).split("\n")[2], "sat", from);
}
console.log(
	"Delayed expiry settlement consumes one attempt and cannot overwrite a competing close or newer reservation",
);

const responseEnd = expiryProof.indexOf(
	"(push)",
	expiryProof.indexOf("(assert (outstanding prior"),
);
ok(responseEnd > expiryEnd);
const delayedReceipts =
	expiryProof.slice(0, responseEnd) + read("DelayReceipt.smt2");
strictEqual(
	check(delayedReceipts),
	"unsat\nunsat\nunsat\nunsat" + "\nsat".repeat(7),
);
for (const [from, to] of [
	["(ite finalReceipt reportedOutcome finalCode)", "reportedOutcome"],
	["(and inFlight response)", "response"],
	[
		"(and arrived returned (not mismatch) (not submitted))",
		"(and arrived returned (not submitted))",
	],
	["(ite finalReceipt success acceptedByProvider)", "success"],
	["(ite invoke savedEvidence actionToken)", "actionToken"],
	["(and settling flush)", "flush"],
	["(and won replied)", "replied"],
	["(advance last false false tracked", "(advance last false false (rev last)"],
	["(and attemptClose delivered)", "attemptClose"],
	["(count attemptClose)", "(count won)"],
	["(count arrived)", "(count finalReceipt)"],
	["(and inFlight (not arrived))", "inFlight"],
] as const) {
	ok(delayedReceipts.includes(from), from);
	strictEqual(
		check(delayedReceipts.replace(from, to)).split("\n")[3],
		"sat",
		from,
	);
}
console.log(
	"Delayed provider receipts preserve evidence, settle at most once and never acknowledge a superseded action",
);

const outcomeCut = delayedReceipts.indexOf(
	"(push)",
	delayedReceipts.indexOf("(assert (lifecycle prior"),
);
ok(outcomeCut > responseEnd);
const outcomes =
	delayedReceipts.slice(0, outcomeCut) + read("DelayOutcome.smt2");
const witnesses = Array.from(
	{ length: 10 },
	(_, i) =>
		`(push)(assert (and (= verdict 0) (= newVerdict ${i + 1})))(check-sat)(pop)`,
).join("\n");
strictEqual(
	check(outcomes + witnesses),
	"unsat\n".repeat(5) + "sat\n".repeat(9) + "sat",
);
for (const [from, to] of [
	["(and granted (not acknowledgeFirst))", "granted"],
	["(and arrived (not returned))", "arrived"],
	["(and arrived returned mismatch)", "false"],
	["(ite invalid 5", "(ite invalid 4"],
	["(ite submitReceipt 6", "(ite submitReceipt 0"],
	["(or send attemptClose)", "attemptClose"],
	["(and localAck acceptedByProvider)", "localAck"],
	["(ite declinedAck 10 verdict)", "(ite declinedAck 10 0)"],
	["(ite heldReply 8", "(ite heldReply 9"],
	["(+ expireN sentN)", "sentN"],
	["(and won replied)", "replied"],
] as const) {
	ok(outcomes.includes(from), from);
	strictEqual(check(outcomes.replace(from, to)).split("\n")[4], "sat", from);
}
console.log(
	"Each delayed grant retains exactly one live state or immutable actor outcome across all subsequent writes",
);

const counterLaw = read("QueueEffects.smt2");
const countStart = counterLaw.indexOf("(define-fun counts ");
const countEnd = counterLaw.indexOf("(assert (counts ");
ok(countStart >= 0 && countEnd > countStart);
const delayedEffects = read("DelayEffects.smt2").replace(
	"@counts",
	counterLaw.slice(countStart, countEnd),
);
strictEqual(
	check(outcomes + delayedEffects),
	"unsat\n".repeat(6) + "sat\nsat\nsat\nsat",
);
for (const [from, to] of [
	["(and (= v 7) (= sent 1))", "(= v 7)"],
	["(count (invokedVerdict v sent))", "0"],
	["(count flight)", "0"],
	["(count due)", "0"],
	["(count (or (<= 1 v 3) (and (= v 7) (= sent 0))))", "(count (<= 1 v 3))"],
] as const) {
	ok(delayedEffects.includes(from));
	strictEqual(
		check(outcomes + delayedEffects.replace(from, to)).split("\n")[5],
		"sat",
		from,
	);
}
console.log(
	"Overlapping revisions preserve provider call accounting even when expiry and settlement lose identical acknowledgements",
);
const originPrefix = delayedReceipts.slice(0, outcomeCut);
ok(savedContext && delivery.startsWith(savedContext));
const origin =
	originPrefix +
	delivery.slice(savedContext.length, payloadStart) +
	read("DelayOrigin.smt2");
strictEqual(check(origin), "unsat\n".repeat(4) + "sat\n".repeat(4) + "sat");
for (const [from, to] of [
	["(ite invoke suspended sentPayload)", "sentPayload"],
	["(ite invoke saved sentSnapshot)", "saved"],
	["(ite invoke now sentAt)", "now"],
	["(ite invoke savedEvidence actionToken)", "actionToken"],
	["(= p (decoded ticket))", "true"],
	["(= e (issuedEvidence s))", "true"],
	["(and won replied)", "replied"],
	["(and attemptClose delivered)", "attemptClose"],
] as const) {
	ok(origin.includes(from), from);
	strictEqual(check(origin.replace(from, to)).split("\n")[3], "sat", from);
}
console.log(
	"Delayed actor replies retain the original quoted payload, optimum and invocation-time freshness",
);
