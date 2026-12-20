import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { bind, parse, read } from "./syntax.mts";

const compiledNetworkSource = read("../dist/network.js");

let verified:
	| Readonly<{ quoteFactors: readonly bigint[]; quoteContext: string }>
	| undefined;
export function verifyExpansion() {
	return verifyQuote().quoteFactors;
}
export function verifyQuote() {
	if (verified) return verified;
	const holes = new Map<string, ts.Node>();
	bind(
		parse(`import { compareProviders, parseDecimal, } from "@hobo/economics-calculator";
import { parseNetwork } from "./manifest.js";
export function quoteNetwork(network, request) {
const n=parseNetwork(network);const charges=new Map();
for(const item of compareProviders(request)){
if($unbound)throw new RangeError("unbound price");
if($uncertified)throw new RangeError(\`uncertified price: \${item.status}\`);
const price=parseDecimal(item.cash);
if($invalid)throw new RangeError("fixed price requires exact nonnegative micros");
charges.set(item.id,String(price.coefficient*$radix**BigInt($digits-price.scale)));
}
return parseNetwork({...n,resources:n.resources.map((r)=>({...r,fixedMicros:charges.get(r.id)??r.fixedMicros,})),});
}
export function pathsBetween(resources,source,target,limit){
if(!Number.isSafeInteger(limit)||limit<1||!source||!target||source===target)throw new RangeError("invalid path bounds");
if(new Set(resources.map((r)=>r.id)).size!==resources.length)throw new RangeError("duplicate resource identifier");
let pending={node:source,visited:new Set([source]),hops:[],previous:undefined,};
const paths=[];let work=0;
while(pending){
const state=pending;pending=state.previous;
for(const r of resources){
if($skip)continue;
if($abort)throw new RangeError("incomplete path discovery");
const [first,...rest]=state.hops;const hops=$empty?[r.id]:[first,...rest,r.id];
if($finish){
if($full)throw new RangeError("incomplete path discovery");
try{paths.push({id:JSON.stringify(hops),hops});}
catch(error){if(error instanceof RangeError)throw new RangeError("incomplete path discovery",{cause:error});throw error;}
}else{
const visited=new Set(state.visited);visited.add(r.to);
pending={node:r.to,visited,hops,previous:pending};
}
}
}
return paths;
}`),
		parse(compiledNetworkSource),
		holes,
	);
	function expr(id: string) {
		const n = holes.get(`$${id}`);
		ok(n);
		return n.getText();
	}
	const formulas = new Map([
		[
			"r.from !== state.node || state.visited.has(r.to)",
			"(or (distinct from node) known)",
		],
		[
			"r.from !== state.node && state.visited.has(r.to)",
			"(and (distinct from node) known)",
		],
		["++work > limit", "(> (+ work 1) limit)"],
		["++work >= limit", "(>= (+ work 1) limit)"],
		["r.to === target", "(= dest target)"],
		["r.to !== target", "(distinct dest target)"],
	]);
	const definitions = ["skip", "abort", "finish"].map((id) => {
		const body = formulas.get(expr(id));
		ok(body);
		return `(define-fun ${id} () Bool ${body})`;
	});
	const radix = expr("radix"),
		digits = expr("digits");
	ok(/^\d{1,2}n$/.test(radix) && /^\d$/.test(digits) && Number(digits) >= 6);
	const factors = Array.from({ length: 7 }, (_, scale) => {
		return BigInt(radix.slice(0, -1)) ** BigInt(Number(digits) - scale);
	});
	const exact = factors.map((factor, scale) => {
		return `(= (* coefficient ${factor} ${10 ** scale}) (* coefficient 1000000))`;
	});
	definitions.push(`(define-fun exact () Bool (and ${exact.join(" ")}))`);
	const script = read("Expansion.smt2").replace(
		"; executable",
		definitions.join("\n"),
	);
	const check = (program: string) =>
		execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:60"], {
			encoding: "utf8",
			input: program,
		}).trim();
	strictEqual(check(script), "sat\nunsat\nsat\nsat\nsat");
	for (const definition of definitions) {
		strictEqual(
			check(
				script.replace(
					definition,
					definition.replace(/Bool .+$/, "Bool false)"),
				),
			).split("\n")[1],
			"sat",
		);
	}
	strictEqual(
		check(
			script.replace("(> (+ work 1) limit)", "(>= (+ work 1) limit)"),
		).split("\n")[1],
		"sat",
	);
	const empty = expr("empty");
	ok(empty === "first === undefined" || empty === "first !== undefined");
	const append = read("HopAppend.smt2").replace(
		"@empty",
		empty === "first === undefined" ? "(= n 0)" : "(distinct n 0)",
	);
	strictEqual(check(append), "sat\nunsat\nsat\nsat\nsat");
	for (const [from, to] of [
		["(= n 0)", "(distinct n 0)"],
		["(rest (- probe 1))", "(rest probe)"],
		["(select prior 0)", "edge"],
		["(+ 2 restSize)", "(+ 1 restSize)"],
		["(<= probe restSize)", "(< probe restSize)"],
	] as const)
		strictEqual(check(append.replace(from, to)).split("\n")[1], "sat", from);
	strictEqual(expr("full"), "paths.length === 4294967295");
	const stack = read("DiscoveryStack.smt2").replace(
		"; executable",
		["(define-fun full () Bool (= outputs 4294967295))", definitions[1]].join(
			"\n",
		),
	);
	strictEqual(check(stack), "sat\nunsat\nsat\nsat\nsat");
	for (const [from, to] of [
		["(= outputs 4294967295)", "(= outputs 4294967294)"],
		["(store stack size child)", "(store stack (+ size 1) child)"],
		["(ite pushed (+ size 1) size)", "size"],
		["(or taken (= i slot))", "taken"],
		["(ite completed (+ outputs 1) outputs)", "(+ outputs 1)"],
	] as const)
		strictEqual(check(stack.replace(from, to)).split("\n")[1], "sat", from);

	const coverage = read("DiscoveryCoverage.smt2").replace(
		"; executable",
		[
			...definitions.slice(0, 3),
			stack.split("\n").find((line) => line.startsWith("(define-fun full ")),
		].join("\n"),
	);
	strictEqual(check(coverage), "sat\nunsat\nsat\nsat\nsat\nsat");
	for (const [from, to] of [
		["(<= k wanted)", "(< k wanted)"],
		["(and queued appended)", "queued"],
		["(and emitted appended)", "appended"],
		["(and advance (not finish))", "(and advance finish)"],
		["(store prefix depth", "(store witness depth"],
		["(= scan wanted))))", "true)))"],
		["(and (= from node) (not known)", "(and (= from node) true"],
		["(and finish (or full (not encoded)))", "(and finish full)"],
	] as const)
		strictEqual(check(coverage.replace(from, to)).split("\n")[1], "sat", from);
	const admissionGuards = [
		["unbound", "!n.resources.some((r) => r.id === item.id)", "(not bound)"],
		["uncertified", 'item.status !== "estimated"', "(not estimated)"],
		[
			"invalid",
			"!price || price.coefficient < 0n || price.scale > 6",
			"(or (not parsed) (< coefficient 0) (> scale 6))",
		],
	] as const;
	const guards = admissionGuards.map(([id, source, meaning]) => {
		strictEqual(expr(id), source);
		return `(define-fun ${id} () Bool ${meaning})`;
	});
	const width = read("../data-models/routing.cue").match(
		/^#Micros:\s+string & =~"\^\(0\|\[1-9\]\[0-9\]\{0,(\d+)\}\)\$"$/m,
	)?.[1];
	ok(width);
	ok(
		read("../dist/_generated/cue/data_models/validate.js").includes(
			`"pattern": "^(?:(?:0|[1-9](?:[0-9]){0,${width}}))$", "title": "Micros"`,
		),
	);
	function atScale(term: (factor: bigint, scale: number) => string) {
		return factors.reduceRight(
			(otherwise, factor, scale) =>
				`(ite (= scale ${scale}) ${term(factor, scale)} ${otherwise})`,
			"0",
		);
	}
	const quoteAdmission = read("QuoteAdmission.smt2").replace(
		"; executable",
		[
			...guards,
			`(define-fun limit () Int ${10n ** (BigInt(width) + 1n)})`,
			`(define-fun micros () Int ${atScale((f) => `(* coefficient ${f})`)})`,
			`(define-fun denominator () Int ${atScale((_, s) => String(10 ** s))})`,
			"(define-fun aligned () Int (* coefficient 1000000))",
			`(define-fun represented () Int ${atScale((_, s) => `(* micros ${10 ** s})`)})`,
		].join("\n"),
	);
	strictEqual(check(quoteAdmission), "sat\nunsat\nsat\nsat\nsat");
	for (const [from, to] of [
		...admissionGuards.map(([, , term]) => [term, "false"] as const),
		["(< coefficient 0)", "(<= coefficient 0)"],
		["(> scale 6)", "(>= scale 6)"],
		["(>= micros limit)", "(> micros limit)"],
		["(or previousOverflow", "(or false"],
		["immediate previousError", "immediate immediate"],
		["(* coefficient 1)", "(* coefficient 2)"],
	] as const)
		strictEqual(
			check(quoteAdmission.replace(from, to)).split("\n")[1],
			"sat",
			from,
		);
	console.log(
		"Quote rejection order, exactness and routing wire bounds proved for normalized decimals",
	);

	const executableQuote = quoteAdmission.split("; For scale")[0];
	ok(executableQuote);
	ok(executableQuote?.includes("(define-fun result"));
	const replayModule = parse(read("quote.mts"));
	function replayFunction(name: string) {
		const fn = replayModule.statements.find(
			(n) => ts.isFunctionDeclaration(n) && n.name?.text === name,
		);
		ok(fn && ts.isFunctionDeclaration(fn) && fn.body);
		return fn;
	}
	const fractionPattern = parse(String.raw`function fraction(s:string){
ok(/^\d+(\.\d+)?$/.test(s));
const [whole,part=""]=s.split(".");
ok(whole);
const factor=$factor;
const numerator=BigInt(whole+part)*factor;
const scale=10n**BigInt(part.length);
return {numerator,scale};
}`).statements[0];
	ok(fractionPattern);
	const replayScale = new Map<string, ts.Node>();
	bind(fractionPattern, replayFunction("fraction"), replayScale);
	strictEqual(replayScale.get("$factor")?.getText(), String(factors[0]) + "n");
	const priceLoop = replayFunction("certifyPrices").body?.statements.find(
		ts.isForOfStatement,
	);
	const loopPattern = parse(
		[
			"for(const price of certificate.report){",
			'if(!network.resources.some((r)=>r.id===price.id))return reject("unbound price");',
			'if(price.status!=="estimated")return reject(`uncertified price: ${price.status}`);',
			"strictEqual(price.currency,currency);",
			'const precision="fixed price requires exact nonnegative micros";',
			'if(price.cash.startsWith("-"))return reject(precision);',
			"const {numerator,scale}=fraction(price.cash);",
			"if(numerator%scale!==0n)return reject(precision);",
			"charges.set(price.id,String(numerator/scale));",
			"}",
		].join("\n"),
	).statements[0];
	ok(loopPattern && priceLoop);
	bind(loopPattern, priceLoop, new Map());
	const resourcePattern = parse(
		[
			"for(const [index,resource] of network.resources.entries()){",
			"const cash=charges.get(resource.id);ok(cash);",
			"if(cash.length>$width){",
			'const rejection={name:"CueConstraintError",definition:"Network",message:new RegExp(`^#Network: /resources/${index}/fixedMicros `),};',
			"throws(()=>quoteNetwork(input.network,request),rejection);",
			"return {pricing,rejection};",
			"}resource.fixedMicros=cash;",
			"}",
		].join("\n"),
	).statements[0];
	const resourceLoop = replayFunction("certifyPrices").body?.statements.filter(
		ts.isForOfStatement,
	)[1];
	ok(resourcePattern && resourceLoop);
	const resourceTerms = new Map<string, ts.Node>();
	bind(resourcePattern, resourceLoop, resourceTerms);
	const widthGuard = resourceTerms.get("$width");
	ok(widthGuard && ts.isNumericLiteral(widthGuard));
	const places = Number(width) + 1;
	let lower = String(10n ** BigInt(places));
	for (let n = places; n > 0; n--)
		lower = `(ite (= n ${n}) ${10n ** BigInt(n - 1)} ${lower})`;
	const wireProof = read("QuoteWire.smt2")
		.replace("@limit", String(10n ** BigInt(places)))
		.replace("@lower", lower)
		.replaceAll("@width", String(places))
		.replace("@guard", widthGuard.text);
	strictEqual(check(wireProof), "unsat\nsat\nsat\nsat\nunsat\nsat\nsat");
	for (const [from, to, i] of [
		["(> digits", "(>= digits", 0],
		["(>= value limit)", "(> value limit)", 0],
		["(* value 10)", "(* value 11)", 0],
		["(and (= first (- 1)) tooWide)", "tooWide", 4],
		["cursor first))", "(+ cursor 1) first))", 4],
		["(= probe cursor)", "(< probe cursor)", 4],
	] as const)
		strictEqual(check(wireProof.replace(from, to)).split("\n")[i], "sat", from);
	console.log(
		"Canonical decimal width and the earliest rejected resource agree through every quote prefix",
	);
	const microFactor = factors[0];
	ok(microFactor);
	const precisionProof =
		executableQuote +
		read("QuotePrecision.smt2")
			.replace(
				"@units",
				atScale((_, s) => `(* q ${10 ** s})`),
			)
			.replace("@factor", String(microFactor));
	strictEqual(check(precisionProof), "unsat\nsat\nsat\nsat\nunsat\nsat\nsat");
	for (const [from, to, index] of [
		["(distinct r 0)", "false", 0],
		["(or negative", "(or false", 0],
		["(* 10000000 candidate)", "(* 1000000 candidate)", 0],
		["(= q micros)", "(= q coefficient)", 0],
		["(* n 10)", "(* n 9)", 4],
		["(* d 10)", "(* d 9)", 4],
	] as const)
		strictEqual(
			check(precisionProof.replace(from, to)).split("\n")[index],
			"sat",
			from,
		);
	console.log(
		"Quote replay preserves integer micros and exactness through arbitrary decimal padding",
	);
	const fold = executableQuote + read("QuoteFold.smt2");
	strictEqual(check(fold), "sat\nunsat\nsat\nsat");
	for (const [from, to] of [
		["(< a 4)", "(<= a 4)"],
		["(ite (= b 0) a b)", "b"],
		["(joinQuote result suffix)", "(joinQuote suffix result)"],
		["(joinQuote result suffix)", "(joinQuote prefix suffix)"],
		["(joinQuote result suffix)", "result"],
	] as const)
		strictEqual(check(fold.replace(from, to)).split("\n")[1], "sat", from);
	const context = fold.split("(check-sat)")[0];
	ok(context);
	ok(context?.includes("(define-fun batch"));
	const quoteContext = context
		.replace("(set-logic QF_LIA)", "")
		.replaceAll(
			/\b(result|first|limit|prefix|suffix|item|bound|scale|invalid|candidate|immediate|overflow|batch|aligned|represented|estimated|parsed|unbound|uncertified|previousError|previousOverflow)\b/g,
			"quote_$1",
		);
	strictEqual(
		check(`${quoteContext}(assert (= quote_batch 0))(check-sat)`),
		"sat",
	);
	verified = Object.freeze({
		quoteFactors: Object.freeze(factors),
		quoteContext,
	});
	return verified;
}
