import { ok, strictEqual, throws } from "node:assert/strict";

const nameSymbols = new Map(
	Object.entries({
		"[a-z0-9]": "01ag",
		"[0-9a-z]": "01ag",
		"[a-f0-9]": "01a",
		"[0-9a-f]": "01a",
		"[a-z0-9_-]": "01ag_-",
		"[\\-0-9_a-z]": "01ag_-",
	}),
);
const alphabet = ["0", "1", "a", "g", "_", "-", ".", "A", "other"];
const atoms = [
	...nameSymbols.keys(),
	"[A-Z]",
	"[0-9]",
	"[1-9]",
	"0",
	"-",
	"\\.",
];
type Edge = { to: number; symbol: string };
type Fragment = { start: number; end: number };
function expandRepetitions(expression: string) {
	ok(expression.startsWith("/^") && expression.endsWith("$/"));
	ok(!expression.includes("}?"), "lazy bounded repetition");
	return expression
		.slice(2, -2)
		.replaceAll("(?:", "(")
		.replace(/\((\[[^\]]+\])\)(?=\{)/g, "$1")
		.replace(
			/(\[[^\]]+\])\{(\d+)(?:,(\d+))?\}/g,
			(_, atom: string, start: string, end?: string) => {
				ok(atoms.includes(atom), "unsupported repetition atom");
				const min = Number(start),
					max = Number(end ?? start);
				ok(min <= max && max <= 128);
				return atom.repeat(min) + `${atom}?`.repeat(max - min);
			},
		);
}
function machine(expression: string) {
	const text = expandRepetitions(expression);
	const edges: Edge[][] = [];
	function state() {
		edges.push([]);
		return edges.length - 1;
	}
	function edge(from: number, to: number, symbol = "") {
		const list = edges[from];
		ok(list);
		list.push({ to, symbol });
	}
	let i = 0;
	function sequence(): Fragment {
		const start = state();
		let end = start;
		while (i < text.length && text[i] !== ")" && text[i] !== "|") {
			let atom: Fragment;
			if (text[i] === "(") {
				i++;
				atom = choice();
				strictEqual(text[i++], ")");
			} else {
				const symbol = atoms.find((x) => text.startsWith(x, i));
				ok(symbol, text.slice(i));
				i += symbol.length;
				atom = { start: state(), end: state() };
				edge(atom.start, atom.end, symbol);
			}
			const out = state();
			edge(end, atom.start);
			edge(atom.end, out);
			const repeat = text[i];
			if (repeat === "?" || repeat === "*" || repeat === "+") {
				i++;
				if (repeat !== "+") edge(end, out);
				if (repeat !== "?") edge(atom.end, atom.start);
			}
			end = out;
		}
		return { start, end };
	}
	function choice(): Fragment {
		const start = state(),
			end = state();
		for (;;) {
			const part = sequence();
			edge(start, part.start);
			edge(part.end, end);
			if (text[i] !== "|") break;
			i++;
		}
		return { start, end };
	}
	const root = sequence();
	ok(text[i] !== "|", "unanchored alternative");
	strictEqual(i, text.length);
	function closure(initial: number[]) {
		const result = new Set(initial);
		for (const from of result)
			for (const e of edges[from] ?? []) if (!e.symbol) result.add(e.to);
		return [...result].sort((a, b) => a - b);
	}
	function step(states: number[], c: string) {
		const next: number[] = [];
		for (const from of states)
			for (const e of edges[from] ?? []) {
				const matches =
					e.symbol === "[A-Z]"
						? c === "A"
						: e.symbol === "[0-9]"
							? c === "0" || c === "1"
							: e.symbol === "[1-9]"
								? c === "1"
								: e.symbol === "\\."
									? c === "."
									: c === e.symbol;
				if (matches || nameSymbols.get(e.symbol)?.includes(c)) next.push(e.to);
			}
		return closure(next);
	}
	return {
		initial: closure([root.start]),
		step,
		accept: (states: number[]) => states.includes(root.end),
	};
}
type Phase =
	| "initial"
	| "sign"
	| "zero"
	| "integer"
	| "point"
	| "fraction"
	| "invalid";
function advance(phase: Phase, c: string): Phase {
	if (phase === "initial" && c === "-") return "sign";
	if (c === "." && (phase === "zero" || phase === "integer")) return "point";
	if (c !== "0" && c !== "1") return "invalid";
	if (phase === "point" || phase === "fraction") return "fraction";
	if (phase === "integer") return "integer";
	if (phase === "initial" || phase === "sign")
		return c === "0" ? "zero" : "integer";
	return "invalid";
}
function accepts(phase: Phase, negative: boolean, positiveDigit: boolean) {
	const complete =
		phase === "zero" || phase === "integer" || phase === "fraction";
	return complete && (!negative || positiveDigit);
}
export function decimalMachine() {
	const phases: Phase[] = [
		"initial",
		"sign",
		"zero",
		"integer",
		"point",
		"fraction",
		"invalid",
	];
	const codes = [45, 46, 48, 49];
	const transition = phases.reduceRight((rest, phase) => {
		const step = codes.reduceRight((fallback, code) => {
			const symbol = String.fromCharCode(code);
			ok(alphabet.includes(symbol));
			return `(ite (= code ${code}) p_${advance(phase, symbol)} ${fallback})`;
		}, "p_invalid");
		return `(ite (= phase p_${phase}) ${step} ${rest})`;
	}, "p_invalid");
	const exits = [];
	for (const phase of phases)
		for (const neg of [true, false])
			for (const seen of [true, false]) {
				if (accepts(phase, neg, seen))
					exits.push(
						`(and (= phase p_${phase}) (= neg ${neg}) (= seen ${seen}))`,
					);
			}
	return `(declare-datatype Phase (${phases.map((p) => `(p_${p})`).join(" ")}))
 (define-fun advance ((phase Phase)(code Int)) Phase ${transition})
 (define-fun accepts ((phase Phase)(neg Bool)(seen Bool)) Bool (or ${exits.join(" ")}))`;
}
function counterexample(language: string, forbidden: string) {
	const include = machine(language),
		exclude = machine(forbidden);
	type Product = {
		a: number[];
		b: number[];
		phase: Phase;
		negative: boolean;
		positiveDigit: boolean;
	};
	const pending: Product[] = [
		{
			a: include.initial,
			b: exclude.initial,
			phase: "initial",
			negative: false,
			positiveDigit: false,
		},
	];
	const visited = new Set<string>();
	for (const s of pending) {
		const id = JSON.stringify(s);
		if (visited.has(id)) continue;
		visited.add(id);
		if (
			(include.accept(s.a) && !exclude.accept(s.b)) !==
			accepts(s.phase, s.negative, s.positiveDigit)
		)
			return true;
		for (const c of alphabet) {
			pending.push({
				a: include.step(s.a, c),
				b: exclude.step(s.b, c),
				phase: advance(s.phase, c),
				negative: s.negative || (s.phase === "initial" && c === "-"),
				positiveDigit: s.positiveDigit || c === "1",
			});
		}
	}
	return false;
}
function representative(code: number) {
	if (code === 48) return "0";
	if (code >= 49 && code <= 57) return "1";
	if (code >= 65 && code <= 90) return "A";
	if (code >= 97 && code <= 102) return "a";
	if (code >= 103 && code <= 122) return "g";
	if (code === 45 || code === 46 || code === 95)
		return String.fromCharCode(code);
	return "other";
}
function verifyRepetition() {
	for (const atom of atoms.filter((x) => x.startsWith("["))) {
		const required = machine(`/^${atom}$/`);
		const optional = machine(`/^${atom}?$/`);
		ok(!required.accept(required.initial) && optional.accept(optional.initial));
		for (const c of alphabet) {
			const after = optional.step(optional.initial, c);
			strictEqual(
				optional.accept(after),
				required.accept(required.step(required.initial, c)),
			);
			for (const other of alphabet)
				ok(!optional.accept(optional.step(after, other)));
		}
		let mandatory = "";
		for (let min = 0; min <= 128; min++) {
			let expected = mandatory;
			for (let max = min; max <= 128; max++) {
				const range = `{${min},${max}}`;
				for (const token of [atom, `(${atom})`, `(?:${atom})`]) {
					strictEqual(expandRepetitions(`/^${token}${range}$/`), expected);
					if (min === max)
						strictEqual(expandRepetitions(`/^${token}{${min}}$/`), expected);
				}
				expected += atom + "?";
			}
			mandatory += atom;
		}
	}
}
let alphabetChecked = false;
function verifyAlphabet() {
	if (alphabetChecked) return;
	verifyRepetition();
	throws(() => machine("/^[z-a]{0}$/"), /unsupported repetition atom/);
	for (const pattern of [/^0|[1-9]$/, /^0|0$/, /^0|$/, /^|0$/]) {
		ok(pattern.test("0x") || pattern.test("x0"));
		throws(() => machine(String(pattern)), /unanchored alternative/);
	}
	const lazy = /^[0-9]{1}?$/;
	strictEqual(lazy.test(""), false);
	throws(() => machine(String(lazy)), /lazy bounded repetition/);
	const native = atoms.map((atom) => new RegExp(`^(?:${atom})$`));
	const compiled = atoms.map((atom) => machine(`/^${atom}$/`));
	const words = new Map<string, string>();
	for (const c of alphabet) {
		const row = compiled
			.map((m) => Number(m.accept(m.step(m.initial, c))))
			.join("");
		ok(!words.has(row), c);
		words.set(row, c);
	}
	const counts = new Map<string, number>();
	for (let code = 0; code <= 65535; code++) {
		const unit = String.fromCharCode(code);
		const row = native.map((atom) => Number(atom.test(unit))).join("");
		const c = words.get(row);
		ok(c, String(code));
		counts.set(c, (counts.get(c) ?? 0) + 1);
		strictEqual(c, representative(code), String(code));
	}
	for (const c of alphabet) ok(counts.has(c), c);
	alphabetChecked = true;
	console.log(
		"Every UTF-16 unit matches exactly one product alphabet class across all supported regex atoms",
	);
}
export function verifyLanguage(language: string, forbidden: string) {
	verifyAlphabet();
	strictEqual(counterexample(language, forbidden), false);
	const escaped = `${language.slice(0, -2)}|0$/`;
	ok(new RegExp(escaped.slice(1, -1)).test("12junk"));
	throws(() => counterexample(escaped, forbidden), /unanchored alternative/);
	strictEqual(
		counterexample(language.replace("[1-9]", "[0-9]"), forbidden),
		true,
	);
	strictEqual(counterexample(language, forbidden.replace("0+", "0")), true);
	strictEqual(
		counterexample(language.replace("[0-9]+", "[0-9]*"), forbidden),
		true,
	);
	console.log(
		"Decimal parser language verified by exhaustive product reachability",
	);
}

type WireState = { integer: number; zero: boolean; fraction: number };
function wireCounterexample(source: string, pattern: string) {
	const cue = machine(`/${source}/`);
	const js = machine(`/${pattern}/`);
	const currency = source.includes("[A-Z]");
	const decimal = source.includes("\\.");
	const invalid: WireState = { integer: -1, zero: false, fraction: -1 };
	function transition(s: WireState, c: string): WireState {
		if (s.integer < 0) return invalid;
		if (currency)
			return c === "A" && s.integer < 3
				? { ...s, integer: s.integer + 1 }
				: invalid;
		if (c === "." && decimal && s.integer > 0 && s.fraction < 0)
			return { ...s, fraction: 0 };
		if (c !== "0" && c !== "1") return invalid;
		if (s.fraction >= 0)
			return s.fraction < 36 ? { ...s, fraction: s.fraction + 1 } : invalid;
		if (s.zero || s.integer === (decimal ? 60 : 40)) return invalid;
		return { ...s, integer: s.integer + 1, zero: s.integer === 0 && c === "0" };
	}
	const pending = [
		{
			cue: cue.initial,
			js: js.initial,
			state: { integer: 0, zero: false, fraction: -1 },
		},
	];
	const seen = new Set<string>();
	for (const n of pending) {
		const key = JSON.stringify(n);
		if (seen.has(key)) continue;
		seen.add(key);
		const accept = currency
			? n.state.integer === 3
			: n.state.integer > 0 && n.state.fraction !== 0;
		if (cue.accept(n.cue) !== accept || js.accept(n.js) !== accept) return true;
		for (const c of alphabet)
			pending.push({
				cue: cue.step(n.cue, c),
				js: js.step(n.js, c),
				state: transition(n.state, c),
			});
	}
	return false;
}
export function verifyWireLanguage(source: string, pattern: string) {
	verifyAlphabet();
	strictEqual(wireCounterexample(source, pattern), false);
	for (const [a, b] of [
		["{3}", "{2}"],
		["[1-9]", "[0-9]"],
		["0,39", "0,40"],
		["0,59", "0,58"],
		["1,36", "0,36"],
		["1,36", "1,35"],
	] as const) {
		if (!source.includes(a)) continue;
		strictEqual(wireCounterexample(source, pattern.replace(a, b)), true);
		strictEqual(wireCounterexample(source.replace(a, b), pattern), true);
	}
}

function mismatch(
	source: string,
	pattern: string,
	kind: "name" | "digest" | "signature",
) {
	const a = machine(`/${source}/`),
		b = machine(`/${pattern}/`);
	const limit = kind === "name" ? 63 : kind === "digest" ? 64 : 128;
	const pending = [{ left: a.initial, right: b.initial, n: 0 }];
	const seen = new Set<string>();
	for (const state of pending) {
		const key = JSON.stringify(state);
		if (seen.has(key)) continue;
		seen.add(key);
		const valid = kind === "name" ? state.n >= 1 : state.n === limit;
		if (a.accept(state.left) !== valid || b.accept(state.right) !== valid)
			return true;
		for (const c of alphabet) {
			const allowed =
				kind === "name" ? (state.n === 0 ? "01ag" : "01ag_-") : "01a";
			pending.push({
				left: a.step(state.left, c),
				right: b.step(state.right, c),
				n:
					state.n >= 0 && state.n < limit && allowed.includes(c)
						? state.n + 1
						: -1,
			});
		}
	}
	return false;
}
export function identifierPattern(source: string) {
	verifyAlphabet();
	const kind =
		source === "^[a-z0-9][a-z0-9_-]{0,62}$"
			? "name"
			: source === "^[a-f0-9]{64}$"
				? "digest"
				: "signature";
	const pattern =
		kind === "name"
			? "^[0-9a-z](?:[\\-0-9_a-z]){0,62}$"
			: source.replace("[a-f0-9]", "(?:[0-9a-f])");
	strictEqual(mismatch(source, pattern, kind), false);
	const mutant =
		kind === "name"
			? pattern.replace("62", "63")
			: pattern.replace("0-9a-f", "0-9a-z");
	strictEqual(mismatch(source, mutant, kind), true);
	return pattern;
}

function rejectedAmount(source: string, language: string, forbidden: string) {
	const wire = machine("/" + source + "/");
	const allowed = machine(language);
	const excluded = machine(forbidden);
	const queue = [{ w: wire.initial, a: allowed.initial, b: excluded.initial }];
	const visited = new Set<string>();
	for (const state of queue) {
		const key = JSON.stringify(state);
		if (visited.has(key)) continue;
		visited.add(key);
		if (
			wire.accept(state.w) &&
			(!allowed.accept(state.a) || excluded.accept(state.b))
		)
			return true;
		for (const c of alphabet) {
			const w = wire.step(state.w, c);
			if (w.length)
				queue.push({
					w,
					a: allowed.step(state.a, c),
					b: excluded.step(state.b, c),
				});
		}
	}
	return false;
}
export function verifyAmountLanguage(
	source: string,
	language: string,
	forbidden: string,
) {
	verifyAlphabet();
	strictEqual(rejectedAmount(source, language, forbidden), false);
	strictEqual(
		rejectedAmount(source, language.replace("[0-9]+", "0+"), forbidden),
		true,
	);
	strictEqual(
		rejectedAmount(source, language, forbidden.replace("-0", "0")),
		true,
	);
	for (const symbol of ["[a-f0-9]", "[a-z0-9_-]"]) {
		const relaxed = source.replace("[0-9]", symbol);
		strictEqual(wireCounterexample(relaxed, relaxed), true);
		strictEqual(rejectedAmount(relaxed, language, forbidden), true);
		strictEqual(
			counterexample(language.replaceAll("[0-9]", symbol), forbidden),
			true,
		);
	}
	console.log("Every schema amount passes both emitted decimal parser guards");
}

export function billingDayLanguage(source: string) {
	verifyAlphabet();
	function mismatchDay(pattern: string) {
		const re = machine(pattern);
		const pending = [{ i: 0, q: re.initial }];
		const seen = new Set<string>();
		for (const { i, q } of pending) {
			const key = JSON.stringify([i, q]);
			if (seen.has(key)) continue;
			seen.add(key);
			if (re.accept(q) !== (i === 10)) return true;
			for (const c of alphabet) {
				const allowed = i === 4 || i === 7 ? c === "-" : c === "0" || c === "1";
				pending.push({
					i: i >= 0 && i < 10 && allowed ? i + 1 : -1,
					q: re.step(q, c),
				});
			}
		}
		return false;
	}
	strictEqual(mismatchDay(source), false);
	for (const mutant of [
		source.replace("{4}", "{3}"),
		source.replace("}-", "}"),
		source.replace("[0-9]", "[1-9]"),
	])
		strictEqual(mismatchDay(mutant), true);
}
