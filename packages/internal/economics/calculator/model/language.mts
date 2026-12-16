import { ok, strictEqual } from "node:assert/strict";

type Edge = { to: number; symbol: string };
type Fragment = { start: number; end: number };
function machine(expression: string) {
	ok(expression.startsWith("/^") && expression.endsWith("$/"));
	const text = expression.slice(2, -2);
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
				const symbol = ["[0-9]", "[1-9]", "0", "-", "\\."].find((x) =>
					text.startsWith(x, i),
				);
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
	const root = choice();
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
					e.symbol === "[0-9]"
						? c === "0" || c === "1"
						: e.symbol === "[1-9]"
							? c === "1"
							: e.symbol === "\\."
								? c === "."
								: c === e.symbol;
				if (matches) next.push(e.to);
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
		const complete =
			s.phase === "zero" || s.phase === "integer" || s.phase === "fraction";
		if (
			(include.accept(s.a) && !exclude.accept(s.b)) !==
			(complete && (!s.negative || s.positiveDigit))
		)
			return true;
		for (const c of ["0", "1", "-", ".", "other"]) {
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
export function verifyLanguage(language: string, forbidden: string) {
	strictEqual(counterexample(language, forbidden), false);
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
