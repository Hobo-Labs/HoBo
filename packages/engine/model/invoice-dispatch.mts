import { ok, strictEqual } from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";
import { decimalExit } from "@hobo/economics-calculator/model/check-decimal";
import {
	invoiceKernel,
	offerContext,
} from "@hobo/economics-calculator/model/check-wallet";
import { verifyCompiler } from "@hobo/economics-routing/model/compiler";
import { eventRanking } from "@hobo/economics-routing/model/compose";
import { verifyQuote } from "@hobo/economics-routing/model/expansion";
import { verifyFrontier } from "@hobo/economics-routing/model/frontier";
import { solveSmt } from "@hobo/model-check/smt";
import { repoPath } from "@hobo/repo-root";
import type { PrecisionBatch } from "./invoice-worker.mts";
import {
	dispatchContext,
	observationContexts,
	settlementContext,
} from "./mailbox.mts";
import { intakeParsers } from "./parser-intake.mts";
import { enginePrice, reservationPrice } from "./price-port.mts";

const { terms } = verifyCompiler();
const { quoteContext, quoteFactors } = verifyQuote();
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
	solveSmt(30, {
		input,
		encoding: "utf8",
	}).trim();
const projected = `
(define-fun allocated () Int ${compile("fixed", "(reserved (ite resourceUsed 1 0))(rent micros)")})
(define-fun marginal () Int ${compile("charge", "(load consumedUnits)(rate unitPrice)")})
(define-fun invoice () Int ${compile("scenario", "(cash (+ otherCharges marginal))(fixed (+ otherFixed allocated))")})
(define-fun budgetBit () Int ${compile("budget", "(bill invoice)(budget ceilingMicros)")})`;
const [pricing, observation] = source.split("; observation");
ok(pricing && observation);
const [intake, invoice] = pricing.split("; invoice");
ok(intake);
ok(invoice);
const gates = [dispatchContext, quoteContext, intake].join("\n");
strictEqual(check(gates), "unsat\nsat\nunsat\nsat\nsat");
for (const [from, to] of [
	["observationPassed comparisonReturned", "observationPassed"],
	["(= quote_batch 0)", "(= quote_item 0)"],
	["(= quote_batch 0)", "(= quote_result 0)"],

	["(> quote_scale 6)", "false"],
	["(< coefficient 0)", "false"],
	["(>= micros quote_limit)", "false"],
] as const)
	strictEqual(check(gates.replace(from, to)).split("\n")[2], "sat", from);
for (const [before, after] of [
	[
		"(and networkParsed pricingParsed observationPassed comparisonReturned",
		"(and pricingParsed observationPassed comparisonReturned",
	],
	[
		"(and networkParsed pricingParsed observationPassed comparisonReturned",
		"(and networkParsed observationPassed comparisonReturned",
	],
	[
		"(and networkParsed pricingParsed observationPassed comparisonReturned",
		"(and networkParsed pricingParsed comparisonReturned",
	],
	["(and routed dispatch)", "(and quoted dispatch)"],
	["(and routed (not reject))", "(not reject)"],
	["(and routed (or held reserve settled))", "(or held reserve settled)"],
	["(ite (= firstError 0) laterError firstError)", "firstError"],
	["(ite (= previousError 0) semanticError previousError)", "semanticError"],
	["(= routeError 0)", "true"],
] as const)
	strictEqual(
		check(gates.replace(before, after)).split("\n")[0],
		"sat",
		before,
	);
const joins = observationContexts.map((context, places) =>
	observation
		.replace("; compiled observation", context)
		.replace("@places", String(10n ** BigInt(places))),
);
ok(joins.length > 0);
const intakeEnd = intake.indexOf("(push)");
ok(intakeEnd > 0);
const pricedIntake = [
	dispatchContext,
	offerContext,
	quoteContext.replace(
		"(declare-const quote_estimated Bool)",
		"(define-fun quote_estimated () Bool offer_charge)",
	),
	intake
		.slice(0, intakeEnd)
		.replace("(declare-const networkParsed Bool)", intakeParsers)
		.replace("(declare-const pricingParsed Bool)", "")
		.replace(
			"(declare-const comparisonReturned Bool)",
			"(define-fun comparisonReturned () Bool offer_returned)",
		),
].join("\n");
const reservationBoundary = settlementContext.indexOf(
	"(assert journal_issued)",
);
ok(reservationBoundary > 0);
const reservationEntry = [
	pricedIntake,
	settlementContext.slice(0, reservationBoundary),
	readFileSync(new URL("ReservationEntry.smt2", import.meta.url), "utf8"),
].join("\n");
strictEqual(check(reservationEntry), `unsat${"\nsat".repeat(9)}`);
for (const [from, to] of [
	["(= entered routed)", "true"],
	["(and reached reserved)", "reserved"],
	["(ite reached stored journal_prior)", "stored"],
	["(and wrote reserve)", "wrote"],
	["(and reached (or held reserve))", "(or held reserve)"],
	["(and wrote acknowledgeFirst)", "acknowledgeFirst"],
	["(and entered (not reject))", "entered"],
	["(ite rejected true true)", "(ite rejected false true)"],
	["(and secondRead clockTwo (not expired) copied)", "copied"],
] as const) {
	ok(reservationEntry.includes(from), from);
	strictEqual(
		check(reservationEntry.replace(from, to)).split("\n")[0],
		"sat",
		from,
	);
}
console.log(
	"Every priced call and settlement attempt crosses an acknowledged reservation, with holds and intake faults isolated",
);
const entryFacts = reservationEntry
	.slice(pricedIntake.length)
	.split("(push)")[0];
ok(entryFacts?.includes("(define-fun handoff"));
const parserCase = [
	pricedIntake,
	entryFacts,
	readFileSync(new URL("ParserIntake.smt2", import.meta.url), "utf8"),
].join("\n");
strictEqual(check(parserCase), "unsat" + "\nsat".repeat(9));
for (const [from, to] of [
	["arrayExit badPricingShape", "arrayExit false"],
	["arrayExit badNetworkShape", "arrayExit false"],
	[
		"networkReturns badNetworkJson validNetworkSchema",
		"networkReturns false validNetworkSchema",
	],
	[
		"networkReturns badNetworkJson validNetworkSchema",
		"networkReturns badNetworkJson true",
	],
	[
		"pricingReturns badPricingJson validPricingSchema",
		"pricingReturns false validPricingSchema",
	],
	[
		"pricingReturns badPricingJson validPricingSchema",
		"pricingReturns badPricingJson true",
	],
	["(= entered routed)", "(= entered quoted)"],
	["(and entered (not reject))", "(not reject)"],
	["(and reached (or held reserve))", "(or held reserve)"],
] as const) {
	ok(parserCase.includes(from));
	strictEqual(check(parserCase.replace(from, to)).split("\n")[0], "sat", from);
}
console.log(
	"Array guards, generated parser exits and semantic admission precede each signal effect",
);
const precisionBatches: PrecisionBatch[] = [];
const invoiceScripts: string[] = [];
for (const scale of quoteFactors.keys()) {
	const script = [
		pricedIntake,
		invoiceKernel,
		decimalExit,
		invoice
			.replace("@decimal", String(10 ** scale))
			.replaceAll("@places", String(scale))
			.replace("; projected", projected),
	].join("\n");
	invoiceScripts.push(script);
	strictEqual(check(script), "unsat\nunsat\nsat\nsat\nsat", String(scale));
	queuePrecisions(script, joins, scale, "unsat\nunsat\nsat\nsat\nsat");
	if (scale === 6) {
		const sample = joins.at(-1);
		ok(sample);
		for (const link of [
			"(= wire_micros ceilingMicros)",
			"(= wire_seenAt observed)",
			"(= offer_bundle_at wire_quoteTime)",
			"(= offer_offerCount wire_offers)",
			"(= wire_bill invoice)",
			"(= observationPassed wire_accepted)",
		]) {
			strictEqual(
				check(`${script}\n${sample.replace(link, "true")}`).split("\n")[5],
				"sat",
				link,
			);
		}
		for (const [from, to] of [
			["(fundedTotal subtotal fundingCost)", "subtotal"],
			["(ite offer_receipt offer_receiptCash 0.0)", "offer_previousCash"],
			["(ite offer_replayReceipt offer_evidenceCash 0.0)", "0.0"],
			["(and offer_paidRow offer_writeReceipt)", "offer_writeReceipt"],
		] as const)
			strictEqual(check(script.replace(from, to)).split("\n")[0], "sat", from);
		for (const [from, to] of [
			["(= price (/ (to_real emittedCash) 1000000))", "true"],
			["(= scaleRead places)", "true"],
			["(ite (= readSign 1) readDigits (- readDigits))", "(+ 1 readDigits)"],
			["(= sign (ite (< source 0) (- 1) 1))", "true"],
			["(rent micros)", "(rent 0)"],
			["(bill invoice)", "(bill otherFixed)"],
			["(* (ite remainingChecks 1 0) budgetBit)", "(ite remainingChecks 1 0)"],
			["(= previousPrice previousReference)", "true"],
		] as const) {
			strictEqual(check(script.replace(from, to)).split("\n")[1], "sat", from);
		}
	}
}
await verifyPrecisionBatches();
console.log(
	joins.length * quoteFactors.length,
	"invoice and observation scale pairs proved through dispatch",
);
const keySource = readFileSync(
	repoPath(
		import.meta.url,
		"packages/internal/economics/routing/model/QuoteKeys.smt2",
	),
	"utf8",
);
const table = keySource.split("(check-sat)")[0];
ok(table);
ok(table.includes("(define-fun effective"));
const coverage = readFileSync(
	new URL("DispatchCoverage.smt2", import.meta.url),
	"utf8",
);
const keyProof = [
	pricedIntake,
	table.replace("(set-logic QF_AUFLIA)", ""),
].join("\n");
for (const wire of observationContexts) {
	const checked = [keyProof, wire, coverage].join("\n");
	strictEqual(
		check(checked),
		"unsat\nsat\nunsat\nsat\nsat\nsat\nunsat\nsat\nsat",
	);
}
const firstWire = observationContexts[0];
ok(firstWire);
const coverageCase = [keyProof, firstWire, coverage].join("\n");
for (const [from, to] of [
	["(= observationPassed wire_accepted)", "true"],
	["(= offer_offerKeys distinctOffers)", "true"],
	["(= offer_offerCount wire_offers)", "true"],
	["(= offer_preflight 0)", "true"],
	["(= size wire_resources)", "true"],
	["(and queued (not unpaid))", "false"],
	[
		"(define-fun quote_estimated () Bool offer_charge)",
		"(define-fun quote_estimated () Bool true)",
	],
	["(=> quoted (prefixCovered processedOffers count 0))", "true"],
	["(contains remainder (missing probe))", "true"],
	["(ite (select seen k) (select amounts k) fallback)", "fallback"],
	["(and routed dispatch)", "dispatch"],
] as const)
	strictEqual(
		check(coverageCase.replace(from, to)).split("\n")[2],
		"sat",
		from,
	);
console.log(
	"Every dispatched resource resolves to a calculator quote at every supported budget scale",
);

for (const [from, to] of [
	["(ite freshKey 1 0)", "0"],
	[
		"(reachable (+ processedOffers 1) (+ priorKeys (ite freshKey 1 0)))",
		"true",
	],
	["(= offer_offerKeys distinctOffers)", "true"],
	["(= offer_offerCount wire_offers)", "true"],
	["(= offer_preflight 0)", "true"],
	["(+ processedOffers 1)", "processedOffers"],
	["(= (+ r k) distinctOffers)", "(= (+ 1 r k) distinctOffers)"],
] as const)
	strictEqual(
		check(coverageCase.replace(from, to)).split("\n")[0],
		"sat",
		from,
	);

const binding = readFileSync(
	new URL("DispatchBinding.smt2", import.meta.url),
	"utf8",
).replace(
	"@rent",
	compile("fixed", "(reserved (ite resourceUsed 1 0))(rent (effective probe))"),
);
const writeMap = table
	.replace("(set-logic QF_AUFLIA)", "")
	.replace("(declare-const price Int)", "")
	.replace("(store amounts key price)", "(store amounts key micros)");
ok(writeMap.includes("(store amounts key micros)"));
for (const [scale, script] of invoiceScripts.entries()) {
	const linked = [script, writeMap, binding].join("\n");
	strictEqual(
		check(linked),
		"unsat\nunsat\nsat\nsat\nsat\nunsat\nsat\nsat\nunsat\nsat\nsat",
	);
	if (scale === 6) {
		for (const [from, to, slot] of [
			["(store amounts key micros)", "(store amounts key fallback)", 5],
			["(store amounts key micros)", "(store amounts probe micros)", 5],
			["(= (select expectedAt key) referencePrice)", "true", 5],
			["(agrees seen amounts probe)", "true", 5],
			["(= count size)", "true", 8],
			["(rent (effective probe))", "(rent fallback)", 8],
			["(+ fixedPrefix selectedRent)", "selectedRent", 8],
		] as const)
			strictEqual(
				check(linked.replace(from, to)).split("\n")[slot],
				"sat",
				from,
			);
	}
}

for (const [from, to] of [
	["(ite repeat 0 1)", "1"],
	["(- wire_offers n)", "(+ wire_offers n)"],
	["(< k n)", "(<= k n)"],
	["(= successor distinctOffers)", "true"],
] as const)
	strictEqual(
		check(coverageCase.replace(from, to)).split("\n")[6],
		"sat",
		from,
	);

const solverContext = verifyFrontier();
const ranked = eventRanking();
ok(ranked.startsWith(solverContext));
const rows = ranked.slice(solverContext.length).split("(check-sat-using")[0];
ok(rows?.includes("rival_failedTotal"));
const eventResult = readFileSync(
	new URL("EventDispatch.smt2", import.meta.url),
	"utf8",
);
const settlementResult = readFileSync(
	new URL("InvoiceSettlement.smt2", import.meta.url),
	"utf8",
);
const eventContext = eventResult.split("(push)")[0];
ok(eventContext?.includes("(define-fun optimalIssue"));
function simplifyQuery(script: string) {
	return script.replaceAll(
		"(check-sat)",
		"(check-sat-using (then (using-params simplify :som true) solve-eqs smt))",
	);
}
function queuePrecisions(
	prefix: string,
	links: readonly string[],
	scale: number,
	prefixResults = "unsat",
) {
	ok(links.length > 0);
	const batchSize = 6;
	for (let offset = 0; offset < links.length; offset += batchSize) {
		const batch = links.slice(offset, offset + batchSize);
		precisionBatches.push({
			input: simplifyQuery([prefix, ...batch].join("\n")),
			expected: `${prefixResults}${"\nunsat\nsat".repeat(batch.length)}`,
			label: `invoice scale ${scale}, observation scales ${offset}–${offset + batch.length - 1}`,
		});
	}
}
async function verifyPrecisionBatches() {
	const limit = Number(process.env.HOBO_PROOF_WORKERS ?? 4);
	ok(
		Number.isSafeInteger(limit) && limit > 0,
		"HOBO_PROOF_WORKERS must be a positive integer",
	);
	ok(precisionBatches.length > 0);
	const count = Math.min(
		precisionBatches.length,
		availableParallelism(),
		limit,
		4,
	);
	const jobs = precisionBatches.splice(0);
	await Promise.all(
		Array.from({ length: count }, async (_, index) => {
			const batches = jobs.filter((_, i) => i % count === index);
			const worker = new Worker(
				new URL("./invoice-worker.mts", import.meta.url),
				{ workerData: batches },
			);
			let completed = 0;
			worker.once("message", (n: number) => {
				completed = n;
			});
			const [code] = await once(worker, "exit");
			strictEqual(code, 0);
			strictEqual(completed, batches.length);
		}),
	);
}
const charged = readFileSync(
	new URL("ObservationSettlement.smt2", import.meta.url),
	"utf8",
);
const wireLinks = joins.map((join, places) => {
	const start = join.indexOf("(push)", join.indexOf("(push)") + 1);
	ok(start > 0);
	return (
		join.slice(0, start) +
		charged
			.replace("@contract", enginePrice)
			.replaceAll("@places", String(10n ** BigInt(places)))
	);
});
const bill = readFileSync(
	new URL("ReservationBill.smt2", import.meta.url),
	"utf8",
);
function checkPriceMutations(context: string, last: string) {
	function checkMutation(broken: string) {
		const input = [context, broken]
			.join("\n")
			.replaceAll(
				"(check-sat)",
				"(check-sat-using (then (using-params simplify :som true) solve-eqs simplify smt))",
			);
		return check(input).split("\n")[1];
	}
	const split = last.indexOf("(define-fun boundScore");
	ok(split > 0);
	for (const field of [
		"winnerFeasible",
		"rivalFeasible",
		"selectedCost",
		"selectedRisk",
		"selectedPeak",
		"rivalCost",
		"rivalRisk",
		"rivalPeak",
	]) {
		const target = "(= " + field + " ";
		const binding = last.slice(split);
		ok(binding.includes(target));
		const broken =
			last.slice(0, split) +
			binding.replace(target, "(distinct " + field + " ");
		strictEqual(checkMutation(broken), "sat", field);
	}
	for (const [from, to] of [
		["(= wire_quoteTime observed)", "(distinct wire_quoteTime observed)"],
		["(<= selectedCost rivalCost)", "(< selectedCost rivalCost)"],
		[
			"(<= 0 selectedCost (* 10000 ceilingMicros))",
			"(<= 0 selectedCost (* 9999 ceilingMicros))",
		],
		["(* 10000000000 wire_amount)", "(* 9999999999 wire_amount)"],
		["(> selected_weight 0)", "(>= selected_weight 0)"],
		[
			"(< selected_eventBill ceilingMicros)",
			"(<= selected_eventBill ceilingMicros)",
		],
		["(* selected_weight selected_eventBill)", "0"],
		["(<= 0 selected_weight 10000)", "(< 0 selected_weight 10000)"],
		["(<= 0 selected_mass 10000)", "(< 0 selected_mass 10000)"],
		["(>= selected_fixed 0)", "(> selected_fixed 0)"],
		["(>= selected_variablePaid 0)", "(> selected_variablePaid 0)"],
		["(* selected_mass selected_fixed)", "0"],
		["(+ selected_mass selected_weight)", "selected_mass"],
		[
			"(= fundingCost offer_evidenceCash)",
			"(distinct fundingCost offer_evidenceCash)",
		],
	] as const) {
		const start = last.indexOf("(define-fun priceGuarantee");
		const end = last.indexOf("(define-fun provedPrice");
		ok(start > 0 && end > start);
		const lemma = last.slice(start, end);
		ok(lemma.includes(from));
		const broken: string =
			last.slice(0, start) + lemma.replace(from, to) + last.slice(end);
		strictEqual(checkMutation(broken), "sat", from);
	}
}
const billLinks = wireLinks.map((link, places) => {
	const cut = link.indexOf("(define-fun authorizedBill");
	ok(cut > 0);
	return (
		link.slice(0, cut) +
		bill
			.replace("@contract", reservationPrice)
			.replaceAll("@places", String(10n ** BigInt(places)))
	);
});
for (const [scale, script] of invoiceScripts.entries()) {
	const account = script.split("(define-fun validity")[0];
	ok(account?.includes("(define-fun referenceBill"));
	const prefix = [account, rows, eventContext, entryFacts].join("\n");
	queuePrecisions(prefix, billLinks, scale);
	if (scale === 6) {
		const last = billLinks.at(-1);
		ok(last);
		const unconfirmed = last.replace(
			"(assert (not (and provedPrice",
			"(assert (and attemptedReservation (not handoff) (not called)))\n(assert (not (and provedPrice",
		);
		ok(unconfirmed !== last);
		checkPriceMutations(prefix, unconfirmed);
		const lost = last.replace(
			"(and handoff (not accepted)",
			"(and attemptedReservation (not handoff) (not accepted)",
		);
		ok(lost !== last);
		strictEqual(
			check(simplifyQuery([prefix, lost].join("\n"))),
			"unsat\nunsat\nsat",
		);
		const zeroWeight = lost.replace(
			"(and attemptedReservation (not handoff)",
			"(and (= selected_weight 0) attemptedReservation (not handoff)",
		);
		ok(zeroWeight !== lost);
		strictEqual(
			check(simplifyQuery([prefix, zeroWeight].join("\n"))),
			"unsat\nunsat\nsat",
		);
		const sample = [prefix, last].join("\n");
		for (const [from, to] of [
			["(= entered routed)", "true"],
			["(and sentInitial reserve)", "sentInitial"],
			["(= wire_revision revision)", "true"],
			["(= wire_bill invoice)", "true"],
			["(= wire_micros ceilingMicros)", "true"],
			["(= offer_offerCount wire_offers)", "true"],
			["(= selected_budget ceilingMicros)", "true"],
			["(fundedTotal subtotal fundingCost)", "subtotal"],
			["(= observationPassed wire_accepted)", "true"],
			["(= wire_seenAt observed)", "true"],
		] as const) {
			ok(sample.includes(from), from);
			strictEqual(
				check(simplifyQuery(sample.replace(from, to))).split("\n")[1],
				"sat",
				from,
			);
		}
	}
}
await verifyPrecisionBatches();
console.log(
	invoiceScripts.length * billLinks.length,
	"precision pairs preserve exact funding and the event optimum before reservation acknowledgement",
);
const start = settlementResult.indexOf("(push)");
ok(start > 0);
for (const [scale, script] of invoiceScripts.entries()) {
	const account = script.split("(define-fun validity")[0];
	ok(account?.includes("(define-fun referenceBill"));
	const handoff = [
		account,
		rows,
		eventContext,
		settlementContext,
		settlementResult.slice(0, start),
	].join("\n");
	queuePrecisions(handoff, wireLinks, scale);

	if (scale === 6) {
		const last = wireLinks.at(-1);
		ok(last);
		checkPriceMutations(handoff, last);
		for (const link of [
			"(= wire_revision revision)",
			"(= wire_safeRevision (<= (- 9007199254740991) wire_revision 9007199254740991))",
			"(= wire_safeExpiry (<= (- 9007199254740991) expires 9007199254740991))",
			"(= wire_bill invoice)",
			"(= wire_micros ceilingMicros)",
			"(= observationPassed wire_accepted)",
			"(= wire_seenAt observed)",
		]) {
			ok(last.includes(link));
			const broken = simplifyQuery(
				[handoff, last.replace(link, "true")].join("\n"),
			);
			strictEqual(check(broken).split("\n")[1], "sat", link);
		}
	}

	const settled = simplifyQuery(
		[account, rows, eventContext, settlementContext, settlementResult].join(
			"\n",
		),
	);
	strictEqual(
		check(settled),
		"unsat\nunsat" + "\nsat".repeat(5),
		String(scale),
	);
	if (scale === 6) {
		for (const [from, to] of [
			["(= entered routed)", "true"],
			["(and secondRead clockTwo (not expired) copied)", "secondRead"],
			["(and actorWon acknowledgeLast)", "(and released acknowledgeLast)"],
			["(advance competing false", "(advance stored false"],
			["(= selected_budget ceilingMicros)", "true"],
			["(fundedTotal subtotal fundingCost)", "subtotal"],
			["(ite rejected true true)", "(ite rejected false true)"],
		] as const) {
			const change = settled.replace(from, to);
			ok(settled !== change, from);
			strictEqual(check(change).split("\n")[1], "sat", from);
		}
	}
	const linked = simplifyQuery([account, rows, eventResult].join("\n"));
	strictEqual(check(linked), "unsat\nunsat\nsat\nsat", String(scale));
	if (scale === 6) {
		for (const [from, to] of [
			[
				"(define-fun comparisonReturned () Bool offer_returned)",
				"(define-fun comparisonReturned () Bool true)",
			],
			[
				"(define-fun quote_estimated () Bool offer_charge)",
				"(define-fun quote_estimated () Bool true)",
			],
			["(and queued (not unpaid))", "false"],
			["(+ otherFixed allocated)", "otherFixed"],
			["(+ otherCharges marginal)", "otherCharges"],
			["(= selected_budget ceilingMicros)", "true"],
			["(= answer successCode)", "found"],
			["(le f rival) (<= (value chosen) (value f))", "true"],
		] as const)
			strictEqual(
				check(linked.replaceAll(from, to)).split("\n")[1],
				"sat",
				from,
			);
	}
}
await verifyPrecisionBatches();
console.log(
	invoiceScripts.length * wireLinks.length,
	"budget and quote precision pairs preserve observation identity and price through acknowledged settlements",
);
const quoteInvariant = binding.split("(push)")[0];
ok(quoteInvariant?.includes("(define-fun agrees"));
const dual = readFileSync(
	new URL("SharedQuote.smt2", import.meta.url),
	"utf8",
).replace(
	"@rent",
	compile("fixed", "(reserved (ite uses 1 0))(rent (effective probe))"),
);
const compareQuotes = [
	dispatchContext,
	rows,
	table.replace("(set-logic QF_AUFLIA)", ""),
	quoteInvariant,
	dual,
]
	.join("\n")
	.replaceAll(
		"(check-sat)",
		"(check-sat-using (then (using-params simplify :som true) solve-eqs smt))",
	);
strictEqual(check(compareQuotes), "unsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(rent (effective probe))", "(rent fallback)"],
	["(= count size)", "true"],
	["(agrees seen amounts probe)", "true"],
	["(rent rivalUses)", "(rent winnerUses)"],
	["(rent winnerUses)", "(rent rivalUses)"],
	["(= selected_budget rival_budget)", "true"],
	[
		"(/ (to_real variableCost) 10000000000.0)",
		"(/ (to_real variableCost) 1000000.0)",
	],
	["(= answer successCode)", "found"],
] as const)
	strictEqual(
		check(compareQuotes.replace(from, to)).split("\n")[0],
		"sat",
		from,
	);
console.log(
	"Shared quote selection preserves the exact currency objective and both event budgets for arbitrary resource subsets",
);
const offerGates = [
	pricedIntake,
	readFileSync(new URL("OfferDispatch.smt2", import.meta.url), "utf8"),
].join("\n");
const mutations = [
	["(and matches written)", "written"],
	["(and queued (not unpaid))", "false"],
	["(<= 1 offer_bundle_compiled 4)", "false"],
	["(<= 1 offer_credit_grant 2)", "false"],
	["(and offer_running offer_stop)", "false"],
	["(ite (not offer_receipt) 1 0)", "0"],
	["(ite offer_invalidBundle 3", "(ite offer_invalidBundle 0"],
	[
		"comparisonReturned () Bool offer_returned",
		"comparisonReturned () Bool true",
	],
	["quote_estimated () Bool offer_charge", "quote_estimated () Bool true"],
	["(not offer_laterFailed)", "true"],
	["(>= offer_stopped 0)", "false"],
	["(= offer_preflight 0)", "true"],
	["(and routed dispatch)", "dispatch"],
	["(and routed (not reject))", "(not reject)"],
	["(and routed (or held reserve settled))", "(or held reserve settled)"],
] as const;
const endOfClaim = offerGates.indexOf(
	"(check-sat)",
	offerGates.indexOf("(define-fun effect"),
);
ok(endOfClaim > 0);
const claim = offerGates.slice(0, endOfClaim) + "(check-sat)\n(pop)";
const controls = mutations.map(([from, to]) => {
	const mutant = claim.replace(from, to);
	ok(mutant !== claim, from);
	return mutant;
});
strictEqual(
	check([offerGates, ...controls].join("\n(reset)\n")),
	`unsat${"\nsat".repeat(18 + controls.length)}`,
);
console.log(
	"Every priced dispatch requires a successful comparison and a funded estimate for each offer",
);
