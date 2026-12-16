import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { invoiceKernel } from "../../internal/economics/calculator/model/check-wallet.mts";
import { verifyCompiler } from "../../internal/economics/routing/model/compiler.mts";
import { verifyExpansion } from "../../internal/economics/routing/model/expansion.mts";
import { dispatchContext } from "./mailbox.mts";

const { terms } = verifyCompiler();
function compile(key: string, bindings: string) {
	const body = terms.get(key);
	ok(body, key);
	return `(let (${bindings}) ${body})`;
}
const source = readFileSync(
	new URL("InvoiceDispatch.smt2", import.meta.url),
	"utf8",
);
const check = (input: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:30"], {
		input,
		encoding: "utf8",
	}).trim();
const projected = `
(define-fun allocated () Int ${compile("fixed", "(reserved (ite resourceUsed 1 0))(rent micros)")})
(define-fun marginal () Int ${compile("charge", "(load consumedUnits)(rate unitPrice)")})
(define-fun invoice () Int ${compile("scenario", "(cash (+ otherCharges marginal))(fixed (+ otherFixed allocated))")})
(define-fun budgetBit () Int ${compile("budget", "(bill invoice)(budget ceilingMicros)")})`;
for (const [scale, multiplier] of verifyExpansion().entries()) {
	const script = [
		dispatchContext,
		invoiceKernel,
		`(define-fun denominator () Int ${10 ** scale})`,
		source.replace(
			"; projected",
			`(define-fun micros () Int (* coefficient ${multiplier}))\n${projected}`,
		),
	].join("\n");
	strictEqual(check(script), "unsat\nunsat\nsat\nsat\nsat", String(scale));
	if (scale === 6)
		for (const [from, to] of [
			["(rent micros)", "(rent 0)"],
			["(bill invoice)", "(bill otherFixed)"],
			["(* (ite remainingChecks 1 0) budgetBit)", "(ite remainingChecks 1 0)"],
			["(= previousPrice previousReference)", "true"],
		] as const) {
			strictEqual(check(script.replace(from, to)).split("\n")[1], "sat", from);
		}
}
console.log(
	"Invoice-to-dispatch budget preservation proved at every admitted scale",
);
