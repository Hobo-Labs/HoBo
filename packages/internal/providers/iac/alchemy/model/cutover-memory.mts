import { ok, strictEqual } from "node:assert/strict";
import { read } from "./routing-syntax.mts";
import "./station-key.mts";
export function verifyMemory(priced: string, check: (input: string) => string) {
	const map = read("SagaRun.smt2")
		.split("(set-logic QF_AUFLIA)")[1]
		?.split("(check-sat)")[0];
	ok(map);
	const memory = map
		.replace("(declare-const execution Int)", "")
		.replace("(declare-const payload Int)", "")
		.replace("(declare-const probe Int)", "")
		.replaceAll("(Array Int Int)", "(Array Ticket StartInput)")
		.replaceAll(/\bprior\b/g, "jobsPrior")
		.replaceAll(/\bnext\b/g, "jobsNext")
		.replace("jobsPrior () Int", "jobsPrior () StartInput")
		.replace("replay () Int", "replay () StartInput")
		.replace("jobsPrior 0", "jobsPrior emptyInput")
		.replace("payload 0", "payload emptyInput");
	const end = priced.indexOf("(push)", priced.indexOf("(define-fun sagaRoute"));
	ok(end > 0);
	const input =
		priced.slice(0, end) +
		read("CutoverMemory.smt2").replace("@memory", memory);
	strictEqual(check(input), "unsat" + "\nsat".repeat(3));
	for (const [from, to] of [
		["(= (sourceInput execution) payload)", "true"],
		["(correct stored execution)", "true"],
		["(correct stored probe)", "true"],
		["(store stored execution payload)", "(store stored probe payload)"],
		["(select jobsNext execution)", "(select stored execution)"],
		["(ite first 1 0)", "1"],
		[
			"(cutover sagaRoute sagaVersion sagaTarget",
			"(cutover sagaRoute sagaVersion current",
		],
		["sagaTime sagaPrevious sagaLow", "sagaTime sagaLow sagaPrevious"],
		["stepOne stepTwo stepThree))", "stepTwo stepOne stepThree))"],
	] as const) {
		ok(input.includes(from), from);
		strictEqual(check(input.replace(from, to)).split("\n")[0], "sat", from);
	}
	console.log(
		"Replayed cutovers retain the funded target and full policy input without scheduling duplicate work",
	);
}
