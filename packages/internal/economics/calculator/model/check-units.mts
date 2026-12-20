import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { bind, parse } from "./bind.mts";
import { kernelTerms } from "./check-kernel.mts";
import { forecast, forecastPattern } from "./forecast.mts";

const read = (file: string) =>
	readFileSync(new URL(file, import.meta.url), "utf8");
const holes = new Map<string, ts.Node>();
bind(
	parse(`import { parseAmount } from "./_generated/cue/data_models/parse.js";
import { addDecimal, DECIMAL_ZERO, formatDecimal, } from "./decimal.js";
import { affordable, freeRemaining, midpoint, payable, takeAvailable, } from "./kernel.js";
import { amount } from "./rates.js";
function wireDecimal(value) {
    if (!Number.isFinite(value) || value < 0)
        throw new Error("invalid allocation quantity");
    const [coefficient = "", exponentText = "0"] = value.toString().split("e");
    const [whole = "", fraction = ""] = coefficient.split(".");
    const scale = $shift;
    return {
        coefficient: BigInt(\`\${whole}\${fraction}\`) * $mantissa ** BigInt($zeros),
        scale: $places,
    };
}
function units(value, scale) {
    return value.coefficient * $alignment ** BigInt($exponent);
}
function project(bound, divisor = 1n) {
    const view = new DataView(new ArrayBuffer(8));
    const read = (bits) => {
        view.setBigUint64(0, bits);
        return view.getFloat64(0);
    };
    const fits = (number) => {
        const value = wireDecimal(number);
        const scale = $normal;
        return affordable(units(value, scale), divisor, units(bound, scale));
    };
    if (divisor === 1n) {
        const exact = Number(formatDecimal(bound));
        if (Number.isFinite(exact)) {
            const value = wireDecimal(exact);
            const scale = $fast;
            if ($equal)
                return exact;
        }
    }
    let low = 0n;
    let high = $start;
    while ($guard) {
        const mid = midpoint(low, high);
        if ($chosen)
            low = mid;
        else
            high = mid;
    }
    const result = read(low);
    if (!fits(result) || (high < $limit && fits(read(high))))
        throw new RangeError("invalid allocation projection");
    return result;
}
export function divideDecimalAtMost(value, divisor) {
    if (!Number.isFinite(value) ||
        value < 0 ||
        value > Number.MAX_SAFE_INTEGER ||
        !Number.isSafeInteger(divisor) ||
        divisor < 1)
        throw new Error("invalid allocation conversion");
    return project(wireDecimal(value), BigInt(divisor));
}
function allocate(available, consumed, duration) {
    const scale = consumed.reduce((max, item) => $next, $first);
    const used = consumed.reduce((sum, item) => $used, $zero);
    const free = freeRemaining(units(available, scale), used);
    return {
        free: { coefficient: free, scale },
        reserved: {
            coefficient: takeAvailable(free, units(duration, scale)),
            scale,
        },
    };
}
function bill(duration, reserved, rate) {
    const scale = $billingScale;
    const divisor = 10n ** BigInt(scale);
    return payable(units(duration, scale), units(reserved, scale), rate, divisor);
}
function exact(text) {
    return amount(parseAmount(text));
}
export function allocationQuoteExact(available, consumed, minutes, price) {
    const duration = exact(minutes);
    const rate = exact(price);
    if (rate.scale !== 0)
        throw new RangeError("expected an integer allocation price");
    const { free, reserved } = allocate(exact(available), consumed.map(exact), duration);
    return {
        free: formatDecimal(addDecimal(free, DECIMAL_ZERO)),
        reservedFree: formatDecimal(addDecimal(reserved, DECIMAL_ZERO)),
        paid: bill(duration, reserved, rate.coefficient).toString(),
    };
}
export function allocationQuote(available, consumed, minutes, price) {
    if (!Number.isSafeInteger(price) || price < 0)
        throw new Error("invalid allocation price");
    const duration = wireDecimal(minutes);
    const { free, reserved } = allocate(wireDecimal(available), consumed.map(wireDecimal), duration);
    const reservedFree = project(reserved);
    const paid = bill(duration, wireDecimal(reservedFree), BigInt(price));
    if ($unsafe)
        throw new RangeError("unsafe settlement cost");
    return {
        free: project(free),
        reservedFree,
        paid: Number(paid),
    };
}
${forecastPattern}
`),
	parse(read("../dist/allocation.js")),
	holes,
);
bind(
	parse(`import { addDecimal, divideDecimal, formatDecimal, maxDecimal, minDecimal, multiplyDecimal, parseDecimal, subtractDecimal, DECIMAL_ZERO as zero, } from "./decimal.js";
export function difference(candidate, baseline, clamp = false) {
    const delta = subtractDecimal(candidate, baseline);
    return clamp ? maxDecimal(delta, zero) : delta;
}
export function prorate(consumed, acquisition, face) {
    return divideDecimal(multiplyDecimal(consumed, acquisition), face);
}
export function prorateSlice(consumedBefore, consumed, acquisition, face) {
    const through = prorate(addDecimal(consumedBefore, consumed), acquisition, face);
    const before = prorate(consumedBefore, acquisition, face);
    return through && before && subtractDecimal(through, before);
}
export function settle(line, available, basis = zero) {
    const consumed = $consumed;
    return {
        consumed,
        remaining: $balance,
        billed: $unpaid,
        effective: $effective,
        dueNow: $due,
    };
}
const EXPLICIT_CONVERSIONS = $conversions;
export function convertUnits(value, source, target) {
    const quantity = parseDecimal(value);
    if (!quantity ||
        !source ||
        !target ||
        source.includes("->") ||
        target.includes("->"))
        return undefined;
    if (source === target)
        return formatDecimal(quantity);
    const factor = parseDecimal(EXPLICIT_CONVERSIONS.find(([from,to])=>from===source&&to===target)?.[2] ?? "");
    return factor && formatDecimal(multiplyDecimal(quantity, factor));
}
`),
	parse(read("../dist/settlement.js")),
	holes,
);
forecast(holes);
const conversions = holes.get("$conversions");
ok(conversions && ts.isArrayLiteralExpression(conversions));
const factors = new Map<string, bigint>(
	Object.entries({
		byte: 1n,
		GB: 1000000000n,
		GiB: 2n ** 30n,
		MB: 1000000n,
		MiB: 2n ** 20n,
		second: 1n,
		minute: 60n,
		hour: 3600n,
		token: 1n,
		kTok: 1000n,
		MTok: 1000000n,
	}),
);
const keys = new Set(
	"GB->byte GiB->byte MB->byte MiB->byte GB->GiB GiB->GB minute->second hour->second hour->minute MTok->token token->MTok kTok->token token->kTok".split(
		" ",
	),
);
const laws: string[] = [];
const names = Array.from(factors.keys());
function pairTest(source: string, target: string) {
	const a = names.indexOf(source) + 1,
		b = names.indexOf(target) + 1;
	ok(a && b);
	return `(and (= source ${a}) (= target ${b}))`;
}
const runtimeRows: string[] = [];
const supported = Array.from(keys, (k) => {
	const [a, b] = k.split("->");
	ok(a && b);
	return pairTest(a, b);
});
for (const pair of conversions.elements) {
	ok(ts.isArrayLiteralExpression(pair) && pair.elements.length === 3);
	const [src, dst, decimal] = pair.elements;
	ok(
		src &&
			dst &&
			decimal &&
			ts.isStringLiteral(src) &&
			ts.isStringLiteral(dst) &&
			ts.isStringLiteral(decimal),
	);
	const source = src.text,
		target = dst.text;
	ok(keys.delete(`${source}->${target}`) && /^\d+(\.\d+)?$/.test(decimal.text));
	runtimeRows.push(`(ite ${pairTest(source, target)} (* x ${decimal.text}) `);
	const a = factors.get(source),
		b = factors.get(target);
	ok(a && b);
	laws.push(`(= (* x ${a}) (* x ${decimal.text} ${b}))`);
}
strictEqual(keys.size, 0);
holes.delete("$conversions");
const atoms = new Map(
	Object.entries({
		high: "high",
		low: "low",
		"1n": "1",
		"fits(read(mid))": "fits",
		scale: "scale",
		"value.scale": "original",
		sum: "sum",
		"units(item, scale)": "item",
		"line.billed": "billed",
		available: "available",
		consumed: "consumed",
		"line.effective": "effective",
		basis: "basis",
		"line.dueNow": "due",
	}),
);
const ops = new Map(
	Object.entries({
		"+": "+",
		"-": "-",
		">": ">",
		addDecimal: "+",
		subtractDecimal: "-",
		minDecimal: "minimum",
		difference: "residual",
	}),
);
function emit(n: ts.Node): string {
	const atom = atoms.get(n.getText());
	if (atom) return atom;
	if (ts.isBinaryExpression(n)) {
		const op = ops.get(n.operatorToken.getText());
		ok(op);
		return `(${op} ${emit(n.left)} ${emit(n.right)})`;
	}
	ok(ts.isCallExpression(n));
	const op = ops.get(n.expression.getText());
	ok(op);
	const [a, b, clamp] = n.arguments;
	ok(a && b);
	if (op === "residual")
		ok(clamp?.kind === ts.SyntaxKind.TrueKeyword && n.arguments.length === 3);
	else strictEqual(n.arguments.length, 2);
	return `(${op} ${emit(a)} ${emit(b)})`;
}
const wireAtoms = new Map(
	Object.entries({
		"fraction.length": "fraction",
		"Number(exponentText)": "exp",
		scale: "shift",
		"-scale": "(- shift)",
		"0": "0",
	}),
);
function scaleTerm(node: ts.Node): string {
	const atom = wireAtoms.get(node.getText());
	if (atom) return atom;
	if (ts.isBinaryExpression(node)) {
		strictEqual(node.operatorToken.kind, ts.SyntaxKind.MinusToken);
		return `(- ${scaleTerm(node.left)} ${scaleTerm(node.right)})`;
	}
	ok(
		ts.isCallExpression(node) &&
			!node.questionDotToken &&
			node.expression.getText() === "Math.max",
	);
	const [a, b] = node.arguments;
	ok(a && b && node.arguments.length === 2);
	return `(greatest ${scaleTerm(a)} ${scaleTerm(b)})`;
}
const exponent = holes.get("$exponent");
ok(exponent);
let scientific = read("WireScale.smt2").replace("@align", emit(exponent));
for (const id of ["shift", "zeros", "places", "mantissa", "alignment"]) {
	const key = `$${id}`;
	const node = holes.get(key);
	ok(node, key);
	let term: string;
	if (id === "mantissa" || id === "alignment") {
		ok(ts.isBigIntLiteral(node) && /^[0-9]+n$/.test(node.getText()));
		term = node.getText().slice(0, -1);
	} else term = scaleTerm(node);
	scientific = scientific.replace(`@${id}`, term);
	holes.delete(key);
}
function sentinel(key: string) {
	const literal = holes.get(key);
	ok(literal && ts.isBigIntLiteral(literal));
	holes.delete(key);
	return BigInt(literal.text.slice(0, -1)).toString();
}
const start = sentinel("$start");
const limit = sentinel("$limit");
wireAtoms.set("value.scale", "a");
wireAtoms.set("bound.scale", "b");
const normal = holes.get("$normal");
const fast = holes.get("$fast");
const equal = holes.get("$equal");
ok(normal && fast && equal && ts.isBinaryExpression(equal));
strictEqual(equal.operatorToken.kind, ts.SyntaxKind.EqualsEqualsEqualsToken);
strictEqual(equal.left.getText(), "units(value, scale)");
strictEqual(equal.right.getText(), "units(bound, scale)");
const wireComparison = read("WireCompare.smt2")
	.replace("@normal", scaleTerm(normal))
	.replace("@fast", scaleTerm(fast))
	.replace("@equal", "(= x y)");
for (const key of ["$normal", "$fast", "$equal"]) holes.delete(key);
wireAtoms.set("available.scale", "supply");
wireAtoms.set("duration.scale", "duration");
wireAtoms.set("max", "previous");
wireAtoms.set("item.scale", "places");
const firstScale = holes.get("$first");
const nextScale = holes.get("$next");
const initial = holes.get("$zero");
const usedTerm = holes.get("$used");
const remaining = kernelTerms.get("freeRemaining");
const take = kernelTerms.get("takeAvailable");
ok(
	firstScale &&
		nextScale &&
		initial &&
		ts.isBigIntLiteral(initial) &&
		usedTerm &&
		remaining &&
		take,
);
const allocation = read("AllocationFold.smt2")
	.replace("@first", scaleTerm(firstScale))
	.replace("@next", scaleTerm(nextScale))
	.replace("@zero", BigInt(initial.text.slice(0, -1)).toString())
	.replace("@used", emit(usedTerm))
	.replace("@free", remaining)
	.replace("@take", take);
for (const key of ["$first", "$next", "$zero"]) holes.delete(key);
wireAtoms.set("reserved.scale", "held");
atoms.set("paid", "paid");
atoms.set("BigInt(Number.MAX_SAFE_INTEGER)", "limit");
const common = holes.get("$billingScale");
const unsafe = holes.get("$unsafe");
const payable = kernelTerms.get("payable");
ok(common && unsafe && payable);
const billing = read("AllocationBill.smt2")
	.replace("@common", scaleTerm(common))
	.replace("@payable", payable)
	.replace("@guard", emit(unsafe));
holes.delete("$billingScale");
holes.delete("$unsafe");
const terms = [...holes].map(([key, n]) => {
	const type = ["$guard", "$chosen"].includes(key)
		? "Bool"
		: ["$exponent", "$used"].includes(key)
			? "Int"
			: "Real";
	return `(define-fun impl_${key.slice(1)} () ${type} ${emit(n)})`;
});
const proof = read("Units.smt2")
	.replace("; compiled", terms.join("\n"))
	.replace("; conversions", laws.join("\n"));
function check(text: string) {
	return execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:45"], {
		input: text,
		encoding: "utf8",
	}).trim();
}
strictEqual(check(proof), "sat\nunsat");
for (const law of laws)
	strictEqual(
		check(proof.replace(law, law.replace("(* x ", "(* 2 x "))),
		"sat\nsat",
	);
for (const term of terms) {
	const mutant = term.replace(
		/(Int|Real|Bool) (.*)\)$/,
		(_, type, v) => `${type} (${type === "Bool" ? "not" : "+ 1"} ${v}))`,
	);
	strictEqual(check(proof.replace(term, mutant)), "sat\nsat", term);
}
console.log(
	laws.length,
	"unit conversions, reservation and settlement laws passed",
);
const comparison = parse(
	ts.transpileModule(read("verify-comparison.mts"), {
		compilerOptions: {
			target: ts.ScriptTarget.ESNext,
			module: ts.ModuleKind.ESNext,
		},
	}).outputText,
);
const verifier = comparison.statements.find(
	(n) => ts.isFunctionDeclaration(n) && n.name?.text === "convert",
);
const pattern = parse(`function convert(item,target){
const source=item.unit;
if([source,target].some((u)=>u.includes("->")))return;
if(source===target)return decimal(item.quantity);
const ratios=$rows;
for(const [from,to,numerator,denominator] of ratios)
if(source===from&&target===to)return \`(/ (* \${decimal(item.quantity)} \${decimal(numerator)}) \${decimal(denominator)})\`;
return;
}`).statements[0];
ok(verifier && pattern);
const entries = new Map<string, ts.Node>();
bind(pattern, verifier, entries);
const rows = entries.get("$rows");
ok(rows && ts.isArrayLiteralExpression(rows));
const replayRows: string[] = [];
for (const row of rows.elements) {
	ok(ts.isArrayLiteralExpression(row) && row.elements.length === 4);
	const [src, dst, num, den] = row.elements;
	ok(
		src &&
			dst &&
			num &&
			den &&
			ts.isStringLiteral(src) &&
			ts.isStringLiteral(dst) &&
			ts.isNumericLiteral(num) &&
			ts.isNumericLiteral(den),
	);
	for (const n of [num, den])
		ok(Number.isSafeInteger(Number(n.text)) && Number(n.text) > 0);
	replayRows.push(
		`(ite ${pairTest(src.text, dst.text)} (/ (* x ${num.text}.0) ${den.text}.0) `,
	);
}
function lookup(table: string[]) {
	return table.join("") + "(- 1.0)" + ")".repeat(table.length);
}
function unitsProof(runtime: string[], replay: string[]) {
	return read("UnitLookup.smt2")
		.replace("@size", String(names.length))
		.replace("@runtime", lookup(runtime))
		.replace("@replay", lookup(replay))
		.replace("@supported", `(or ${supported.join(" ")})`);
}
const lookupProof = unitsProof(runtimeRows, replayRows);
strictEqual(check(lookupProof), "unsat\nsat\nsat\nsat\nsat\nsat");
for (const [i] of replayRows.entries())
	strictEqual(
		check(
			unitsProof(
				runtimeRows,
				replayRows.filter((_, j) => i !== j),
			),
		).split("\n")[0],
		"sat",
	);
for (const [from, to] of [
	["(ite refused", "(ite false"],
	["(ite (= source target) x", "(ite (= source target) 0.0"],
	["(= target 1)", "true"],
] as const)
	strictEqual(check(lookupProof.replace(from, to)).split("\n")[0], "sat", from);
const kinds = new Map<string, number>();
for (const [i, group] of [
	"byte GB GiB MB MiB",
	"second minute hour",
	"token kTok MTok",
].entries())
	for (const name of group.split(" ")) kinds.set(name, i + 1);
strictEqual(names.length, kinds.size);
let base = "v",
	family = "u";
for (const [i, name] of names.entries()) {
	const factor = factors.get(name),
		kind = kinds.get(name);
	ok(factor && kind);
	base = `(ite (= u ${i + 1}) (* v ${factor}.0) ${base})`;
	family = `(ite (= u ${i + 1}) ${kind} ${family})`;
}
const chain =
	lookupProof.slice(0, lookupProof.indexOf("(push)")) +
	read("UnitChain.smt2")
		.replace("@base", base)
		.replace("@family", family)
		.replace("@step", lookup(runtimeRows))
		.replace(/@(\w+)/g, (_, key: string) => {
			const i = names.findIndex((n) => n.toLowerCase() === key);
			ok(i >= 0, key);
			return String(i + 1);
		});
strictEqual(check(chain), "unsat\nunsat" + "\nsat".repeat(5));
for (const [from, to, index] of [
	["(* v 1000000.0)", "(* v 1000.0)", 0],
	["(* v 3600.0)", "(* v 60.0)", 0],
	["(* v 1073741824.0)", "(* v 1000000000.0)", 0],
	["(= (family a) (family b))", "(= a b)", 0],
	["(preserves origin initial source x)", "true", 1],
	["(= initial runtime)", "(= initial x)", 1],
	["(preserves origin initial target other)", "true", 1],
] as const) {
	ok(chain.includes(from));
	strictEqual(check(chain.replace(from, to)).split("\n")[index], "sat", from);
}
console.log(
	"Supported conversion chains preserve dimensions, quantities and thresholds across storage, compute time and token units",
);
const affordable = kernelTerms.get("affordable");
const guard = holes.get("$guard");
ok(affordable && guard);
const order = read("WireOrder.smt2")
	.replace("@affordable", affordable)
	.replace("@guard", emit(guard));
strictEqual(check(order), "unsat\nunsat\nunsat\nsat\nsat\nsat\nsat");
for (const [from, to, index] of [
	["(< a b)", "true", 0],
	["(<= (distance x a) (distance x b))", "true", 0],
	["(<= (distance y b) (distance y a))", "true", 0],
	["(=> (= x y) (= a b))", "true", 0],
	["(= (printed 0) 0)", "true", 1],
	[affordable, "(< (* wire divisor) bound)", 1],
	[emit(guard), "false", 2],
	["(= divisor 1)", "true", 2],
	["(= (printed low) bound)", "true", 2],
	["(not (canPay high))", "true", 2],
	["(roundTrips high rival)", "true", 2],
	["(assert (roundTrips low rival))", "(assert true)", 2],
	["(assert (roundTrips rival low))", "(assert true)", 2],
] as const)
	strictEqual(check(order.replace(from, to)).split("\n")[index], "sat", from);
console.log(
	"Nearest round trips preserve wire order and the compiled allocation guard selects the greatest affordable value",
);
strictEqual(check(scientific), "unsat\nunsat\nsat\nsat\nsat\nsat");
for (const [from, to, index] of [
	["(- fraction exp)", "(+ fraction exp)", 0],
	["(greatest 0 (- shift))", "0", 0],
	["(greatest shift 0)", "0", 0],
	["(- scale original)", "scale", 0],
	["(* units 10)", "(* units 2)", 1],
	["(* 10 units)", "units", 1],
	["(+ index 1)", "index", 1],
	["(holds 1 digits)", "(holds 0 digits)", 1],
] as const)
	strictEqual(
		check(scientific.replace(from, to)).split("\n")[index],
		"sat",
		from,
	);
console.log(
	"Allocation wire exponents and both emitted radix powers preserve decimal value at every common scale",
);
const midpoint = kernelTerms.get("midpoint");
const chosen = holes.get("$chosen");
ok(midpoint && chosen);
const capacity = 1n << 63n;
let width = capacity;
for (let step = 0; step < 63; step++) {
	strictEqual(width % 2n, 0n);
	width /= 2n;
}
strictEqual(width, 1n);
const search = read("WireSearch.smt2")
	.replaceAll("@start", start)
	.replaceAll("@limit", limit)
	.replace("@capacity", capacity.toString())
	.replace("@guard", emit(guard))
	.replace("@mid", midpoint)
	.replace("@chosen", emit(chosen));
strictEqual(check(search), "unsat\nunsat\nunsat\nunsat\nsat\nsat\nsat\nsat");
for (const [from, to, index] of [
	[`(= ${start} end)`, "(= 0 end)", 0],
	[capacity.toString(), "1", 0],
	[midpoint, "lo", 1],
	[`(let ((fits (pay mid))) ${emit(chosen)})`, "false", 1],
	["(ite choose mid low)", "mid", 1],
	["(ite choose high mid)", "mid", 1],
	[emit(guard), "false", 2],
	[emit(guard), "true", 3],
] as const)
	strictEqual(check(search.replace(from, to)).split("\n")[index], "sat", from);
console.log(
	"Allocation preserves the affordable bracket and stops within 63 midpoint steps",
);
const aligned = wireComparison.replace("@affordable", affordable);
strictEqual(check(aligned), "unsat\nunsat\nsat\nsat\nsat");
for (const [from, to, index] of [
	[scaleTerm(normal), "b", 0],
	[scaleTerm(fast), "a", 0],
	[affordable, "(< (* wire divisor) bound)", 1],
	["(= x y)", "(<= x y)", 1],
	["(> radix 0)", "(>= radix 0)", 1],
	["(fits (* radix wire) (* radix bound))", "(fits wire (* radix bound))", 1],
	["(exact (* radix wire) (* radix bound))", "(exact (* radix wire) bound)", 1],
] as const)
	strictEqual(check(aligned.replace(from, to)).split("\n")[index], "sat", from);
console.log(
	"Both emitted allocation scale choices preserve exact equality and affordability",
);
strictEqual(check(allocation), "unsat\nunsat\nunsat\nsat\nsat\nsat");
for (const [from, to, index] of [
	[scaleTerm(firstScale), "duration", 0],
	[scaleTerm(nextScale), "previous", 0],
	["(invariant 0 total)", "(invariant 1 total)", 1],
	[emit(usedTerm), "sum", 1],
	[emit(usedTerm), "item", 1],
	[remaining, "(- a used)", 2],
	[take, "a", 2],
	[take, "b", 2],
] as const)
	strictEqual(
		check(allocation.replace(from, to)).split("\n")[index],
		"sat",
		from,
	);
console.log(
	"Allocation scale and consumption folds preserve every prefix and the final reservation",
);
strictEqual(check(billing), "unsat\nunsat\nunsat\nsat\nsat\nsat\nsat");
for (const [from, to, index] of [
	[scaleTerm(common), "duration", 0],
	[scaleTerm(common), "held", 0],
	[payable, "(div raw scale)", 1],
	[payable, "(+ 1 (div raw scale))", 1],
	[emit(unsafe), "(>= paid limit)", 2],
	[emit(unsafe), "false", 2],
	["(>= (* rival scale) raw)", "true", 2],
] as const)
	strictEqual(check(billing.replace(from, to)).split("\n")[index], "sat", from);
console.log(
	"Compiled billing selects the least covering charge and rejects exactly unsafe projections",
);
const projection = read("Projection.smt2");
const decode = projection.match(/^\(define-fun asFloat .*$/m)?.[0];
const maximum = projection.match(/\(bvule hi (#x[0-9a-f]{16})\)/)?.[1];
ok(decode && maximum);
function word(value: string) {
	const n = BigInt(value);
	ok(n >= 0n && n < 1n << 64n);
	return "#x" + n.toString(16).padStart(16, "0");
}
const octets = Array.from(
	{ length: 8 },
	(_, index) =>
		"((_ extract " + (63 - 8 * index) + " " + (56 - 8 * index) + ") x)",
);
const bytes = octets.reduceRight((a, b) => "(concat " + b + " " + a + ")");
const encoding = read("WireEncoding.smt2")
	.replace("@asFloat", decode)
	.replace("@last", maximum)
	.replace("@start", word(start))
	.replace("@limit", word(limit))
	.replace("@bytes", bytes);
strictEqual(check(encoding), "unsat\nunsat\nsat\nsat\nsat");
for (const [from, to, index] of [
	["(_ extract 63 56)", "(_ extract 55 48)", 0],
	[word(start), maximum, 0],
	["(bvult bits limit)", "(bvule bits limit)", 0],
	["(bvule bits last)", "(bvult bits last)", 0],
	[
		"(fp.lt (decoded bits) (decoded other))",
		"(fp.lt (decoded other) (decoded bits))",
		1,
	],
] as const) {
	ok(encoding.includes(from));
	strictEqual(
		check(encoding.replace(from, to)).split("\n")[index],
		"sat",
		from,
	);
}
console.log(
	"Allocation byte round trips, finite search bounds and strict binary64 order agree",
);
