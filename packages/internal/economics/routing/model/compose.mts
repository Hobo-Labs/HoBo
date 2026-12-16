import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { verifyCompiler } from "./compiler.mts";
import { verifyExpansion } from "./expansion.mts";
import { read } from "./syntax.mts";

let verified = false;
export function verifyComposition() {
	if (verified) return;
	const quoteFactors = verifyExpansion();
	const { declarations, terms } = verifyCompiler();
	function term(id: string, ...inputs: [string, string][]) {
		const body = terms.get(id);
		ok(body, id);
		return inputs.length
			? `(let (${inputs.map(([name, value]) => `(${name} ${value})`).join(" ")}) ${body})`
			: body;
	}
	const run = (input: string) =>
		execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:30"], {
			input,
			encoding: "utf8",
		}).trim();
	const proof = read("QuoteComposition.smt2").replace(
		"; compiler",
		declarations,
	);
	for (const [scale, factor] of quoteFactors.entries()) {
		const quote = `(* coefficient ${factor})`;
		const generated = [
			["denominator", String(10 ** scale)],
			["quotedFixed", term("fixed", ["rent", quote])],
			["unitCharge", term("charge")],
			["movement", term("move")],
			[
				"scenarioBill",
				term("scenario", ["fixed", "fixedTotal"], ["cash", "variableTotal"]),
			],
			["passes", term("budget", ["bill", "scenarioBill"])],
			[
				"weighted",
				term("expected", ["fixed", "fixedTotal"], ["cash", "variableTotal"]),
			],
		] as const;
		const lines = generated.map(
			([id, body]) => `(define-fun ${id} () Int ${body})`,
		);
		const script = proof
			.replace("; generated", lines.slice(0, 4).join("\n"))
			.replace("; aggregate", lines.slice(4).join("\n"));
		strictEqual(run(script), "sat\nunsat\nsat\nsat");
		for (const [before, after] of [
			[quote, "0"],
			["(bill scenarioBill)", "(bill variableTotal)"],
			["(fixed fixedTotal)", "(fixed 0)"],
		] as const) {
			strictEqual(
				run(script.replace(before, after)),
				"sat\nsat\nsat\nsat",
				before,
			);
		}
	}
	console.log(
		"Compiled quote, scenario cost, budget and normalized expectation compose at every admitted scale",
	);
	const keys = read("QuoteKeys.smt2");
	strictEqual(run(keys), "sat\nsat\nunsat\nsat\nunsat");
	strictEqual(
		run(keys.replace("(= count size)", "(<= count size)")),
		"sat\nsat\nunsat\nsat\nsat",
	);
	strictEqual(
		run(
			keys.replace(
				"(missing key) (>= price",
				"(select resources key) (>= price",
			),
		),
		"sat\nsat\nsat\nsat\nunsat",
	);
	const counting = read("QuoteCount.smt2");
	strictEqual(run(counting), "sat\nunsat\nunsat\nsat\nunsat");
	strictEqual(
		run(counting.replace("(and absent (not here))", "absent")),
		"sat\nunsat\nunsat\nsat\nsat",
	);

	verified = true;
}
