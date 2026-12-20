import { deepStrictEqual, ok, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { admissionProof } from "./eligibility.mts";
import { semantics } from "./instructions.mts";
import { bind, parse, read } from "./syntax.mts";

const compiledCompileSource = read("../dist/compile.js");

let verified:
	| (() => {
			declarations: string;
			baselineGuard: string;
			terms: Map<string, string>;
	  })
	| undefined;
export function verifyCompiler() {
	if (verified) return verified();
	const holes = new Map<string, ts.Node>();
	bind(
		parse(`import { compareInstants, instant } from "@hobo/core/order";
import { parseNetwork } from "./manifest.js";
import { Program } from "./program.js";
import { mayPromote } from "./recovery.js";
import { Tape } from "./tape.js";
function unique(ids) {
    if ($duplicate)
        throw new RangeError("duplicate routing identifier");
}
function parseResourceIndex(n) {
    unique(n.resources.map((r) => r.id));
    const resources = new Map();
    for (const r of n.resources)
        resources.set(r.id, r);
    unique(n.demands.map((d) => d.id));
    unique(n.events.map((e) => e.id));
    if ($baseline)
        throw new RangeError("expected a required baseline and normalized event probabilities");
    const domains = new Set();
    for (const r of n.resources)
        for (const domain of r.domains)
            domains.add(domain);
    for (const e of n.events)
        for (const domain of e.failed ?? [])
            if ($domain)
                throw new RangeError("unknown failure domain");
    function get(id) {
        const r = resources.get(id);
        if ($resource)
            throw new RangeError("unknown resource");
        return r;
    }
    for (const d of n.demands) {
        unique(d.paths.map((path) => path.id));
        if ($incumbent)
            throw new RangeError("unknown incumbent");
        if ($writer)
            throw new RangeError("writer requires quorum and prior epoch");
        const members = new Set(d.paths[0].voters);
        for (const path of d.paths) {
            let at = d.source;
            for (const id of path.hops) {
                const r = get(id);
                if ($connected)
                    throw new RangeError("disconnected path");
                at = r.to;
            }
            const voters = path.voters ?? [];
            unique(voters);
            for (const id of voters)
                get(id);
            if ($minority)
                throw new RangeError("writer requires strict majority");
            if ($membership)
                throw new RangeError("inconsistent writer membership");
        }
    }
    unique(n.demands.flatMap((d) => (d.writer ? [d.writer] : [])));
    return get;
}
function live(r, event) {
    return $live;
}
export function compile(input) {
    const n = parseNetwork(input), get = parseResourceIndex(n);
    const p = new Program(), lit = (x) => p.literal(x);
    const checks = new Tape();
    let valid = lit(1);
    const requireRule = (rule, term) => {
        checks.push({rule,term,reported:false});
        valid = p.times(valid,term);
    };
    const reserve = new Map(n.resources.map((r) => [r.id, lit(0)]));
    const base = new Map();
    const stale = n.resources
        .filter((r) => $stale)
        .map((r) => r.id);
    const scenarios = n.events.map((event, index) => {
        const load = new Map(n.resources.map((r) => [r.id, lit(0)]));
        const served = event.required ? lit(1) : p.input(2);
        const moves = [];
        const allocations = n.demands.map((d) => {
            const pick = p.input(d.paths.length);
            if (!index)
                base.set(d.id, pick);
            const initial = base.get(d.id);
            if (initial === undefined)
                throw new Error("missing baseline");
            const moved = index
                ? $change
                : d.incumbent
                    ? $switch
                    : lit(0);
            moves.push($move);
            return d.paths.map((path, i) => {
                const selected = $select;
                const hops = path.hops.map(get), voters = (path.voters ?? []).map(get);
                const allowed = (r) => n.regions.includes(r.region);
                const old = d.paths.find((x) => x.id === d.incumbent);
                const locked = $locked;
                const votes = voters.filter((r) => live(r, event)).length;
                const eligible = $eligible;
                requireRule({kind:"eligibility",event:event.id,demand:d.id,path:path.id}, $admission);
                for (const group of [hops,voters]) for (const r of group)
                    reserve.set(r.id, $reserve);
                for (const r of hops)
                    load.set(r.id, $load);
                const recovery = p.plus(lit(event.detectionMs),p.sum(hops.map((r)=>lit(r.recoveryMs))));
                requireRule({kind:"recovery",event:event.id,demand:d.id,path:path.id}, $recover);
                return {
                    selected,
                    demand: d.id,
                    path: path.id,
                    hops,
                    deadline: d.maxLatencyMs,
                    recovery,
                };
            });
        });
        const charges = n.resources.map((r) => {
            const units = load.get(r.id) ?? lit(0);
            requireRule({kind:"capacity",event:event.id,resource:r.id}, $capacity);
            return $charge;
        });
        let delay = lit(0);
        for (const group of allocations) for (const a of group) {
            const pathDelay = p.sum(a.hops.map((r) => $hop));
const latency = $latency;
            requireRule({kind:"latency",event:event.id,demand:a.demand,path:a.path}, $deadline);
            delay = $maximum;
        }
        return {
            id: event.id,
            weight: lit(event.probabilityBps),
            served,
            allocations,
            delay,
            cash: p.plus(p.sum(charges), p.sum(moves)),
        };
    });
    const fixed = p.sum(n.resources.map((r) => $fixed));
    const costs = scenarios.map((s) => $scenario);
    for (const [scenario,cost] of costs.entries())
        requireRule({kind:"budget",scenario}, $budget);
    const risk = p.sum(scenarios.map((s) => $risk));
    requireRule({kind:"availability"}, $availability);
    const latency = scenarios.reduce((v, s) => $peak, lit(0));
    const cost = p.sum(scenarios.map((s) => $expected));
    const scores = { cost, latency, risk };

    return {
        p,
        checks,
        valid,
        scores,
        scenarios,
        costs,
        stale,
        reserve,
        objective: n.objective,
        limit: n.limit,
    };
}
`),
		parse(compiledCompileSource),
		holes,
	);
	const registers = new Map(
		Object.entries({
			initial: "initial",
			pick: "pick",
			served: "served",
			"s.served": "served",
			moved: "moved",
			selected: "chosen",
			"a.selected": "chosen",
			"reserve.get(r.id) ?? lit(0)": "reserved",
			"load.get(r.id) ?? lit(0)": "load",
			recovery: "recovery",
			units: "load",
			pathDelay: "pathDelay",
			latency: "latency",
			delay: "delay",
			"s.cash": "cash",
			fixed: "fixed",
			cost: "bill",
			"s.weight": "weight",
			risk: "risk",
			v: "peak",
			"s.delay": "delay",
		}),
	);
	const times = new Map(
		Object.entries({
			"r.observedAt": "observed",
			"n.now": "now",
			"n.maxAge": "age",
		}),
	);
	const literals = new Map(
		Object.entries({
			"d.paths.findIndex((x) => x.id === d.incumbent)": "incumbent",
			"d.movementMicros ?? 0": "fee",
			i: "position",
			eligible: "eligible",
			"d.units": "amount",
			"n.rtoMs": "rto",
			"r.capacity": "capacity",
			"event.capacityBps ?? 10000": "derating",
			"r.unitMicros": "rate",
			"r.latencyMs": "baseDelay",
			"r.queueMsPerUnit ?? 0": "queue",
			"event.latencyBps ?? 10000": "slowdown",
			"a.deadline": "deadline",
			"r.fixedMicros": "rent",
			"n.budgetMicros": "budget",
			"n.availabilityBps": "availability",
		}),
	);
	const ops = new Map(Object.entries(semantics));
	function immediate(n: ts.Node): string {
		const key = n.getText();
		const name = literals.get(key);
		if (name) return name;
		if (ts.isNumericLiteral(n)) {
			ok(
				/^(0|[1-9][0-9]*)$/.test(key) && Number.isSafeInteger(Number(key)),
				key,
			);
			return key;
		}
		ok(ts.isBinaryExpression(n) && key === "10000 - n.availabilityBps", key);
		return `(- ${immediate(n.left)} ${immediate(n.right)})`;
	}
	function emit(n: ts.Node, used = new Set<string>()): string {
		const key = n.getText();
		const name = registers.get(key);
		if (name) {
			used.add(key);
			return name;
		}
		ok(ts.isCallExpression(n), key);
		const [a, b] = n.arguments;
		ok(a);
		const op = n.expression.getText();
		if (op === "lit" || op === "p.not" || op === "p.all") {
			deepStrictEqual(n.arguments.length, 1);
			if (op === "lit") return immediate(a);
			if (op === "p.not") return `(ite (= ${emit(a, used)} 0) 1 0)`;
			ok(ts.isArrayLiteralExpression(a));
			return `(* 1 ${a.elements.map((element) => emit(element, used)).join(" ")})`;
		}
		ok(b && n.arguments.length === 2 && op.startsWith("p."));
		const meaning = ops.get(op.slice(2));
		ok(meaning, key);
		return `(let ((a ${emit(a, used)})(b ${emit(b, used)})) ${meaning})`;
	}

	function clock(node: ts.Node): string {
		const name = times.get(node.getText());
		if (name) return name;
		if (ts.isNumericLiteral(node) && node.getText() === "0") return "0";
		if (ts.isCallExpression(node)) {
			const op = node.expression.getText();
			if (op === "instant") {
				deepStrictEqual(node.arguments.length, 1);
				const [value] = node.arguments;
				ok(value);
				return clock(value);
			}
			ok(op === "compareInstants", node.getText());
			deepStrictEqual(node.arguments.length, 2);
			const [left, right] = node.arguments.map(clock);
			return `(ite (< ${left} ${right}) (- 1) (ite (> ${left} ${right}) 1 0))`;
		}
		ok(ts.isBinaryExpression(node), node.getText());
		const op = new Map([
			["||", "or"],
			["-", "-"],
			[">", ">"],
		]).get(node.operatorToken.getText());
		ok(op, node.getText());
		return `(${op} ${clock(node.left)} ${clock(node.right)})`;
	}
	const obligations = {
		stale: "(not (and (<= observed now) (<= now (+ observed age))))",
		change: "(ite (= pick initial) 0 1)",
		switch: "(ite (= incumbent pick) 0 1)",
		move: "(ite (and (= served 1) (= moved 1)) fee 0)",
		select: "(ite (and (= served 1) (= position pick)) 1 0)",
		admission: "(ite (and (= chosen 1) (= eligible 0)) 0 1)",
		reserve: "(ite (or (= chosen 1) (= reserved 1)) 1 0)",
		load: "(ite (= chosen 1) (+ load amount) load)",
		recover: "(ite (or (= chosen 0) (<= recovery rto)) 1 0)",
		capacity: "(ite (<= (* 10000 load) (* derating capacity)) 1 0)",
		charge: "(* rate load)",
		hop: "(+ (* queue load) baseDelay)",
		latency: "(ite (= chosen 1) (* slowdown pathDelay) 0)",
		deadline: "(ite (<= latency (* 10000 deadline)) 1 0)",
		maximum: "(ite (>= delay latency) delay latency)",
		fixed: "(ite (= reserved 1) rent 0)",
		scenario: "(+ fixed cash)",
		budget: "(ite (<= bill budget) 1 0)",
		risk: "(ite (= served 1) 0 weight)",
		availability: "(ite (<= (+ risk availability) 10000) 1 0)",
		peak: "(ite (>= peak delay) peak delay)",
		expected: "(+ (* fixed weight) (* weight cash))",
	};
	const held = "reserve.get(r.id) ?? lit(0)";
	const loaded = "load.get(r.id) ?? lit(0)";
	const sources = new Map<string, readonly string[]>(
		Object.entries({
			change: ["initial", "pick"],
			switch: ["pick"],
			move: ["served", "moved"],
			select: ["served", "pick"],
			admission: ["selected"],
			reserve: [held, "selected"],
			load: [loaded, "selected"],
			recover: ["selected", "recovery"],
			capacity: ["units"],
			charge: ["units"],
			hop: [loaded],
			latency: ["pathDelay", "a.selected"],
			deadline: ["latency"],
			maximum: ["delay", "latency"],
			fixed: [held],
			scenario: ["s.cash", "fixed"],
			budget: ["cost"],
			risk: ["s.weight", "s.served"],
			availability: ["risk"],
			peak: ["v", "s.delay"],
			expected: ["s.weight", "s.cash", "fixed"],
		} satisfies Record<Exclude<keyof typeof obligations, "stale">, string[]>),
	);
	function scoped(id: string, node: ts.Node) {
		const allowed = sources.get(id);
		ok(allowed, id);
		const used = new Set<string>();
		const term = emit(node, used);
		deepStrictEqual(used, new Set(allowed), id);
		return term;
	}
	for (const [site, source] of [
		["risk", "p.times(s.weight,p.not(served))"],
		["latency", "p.all([pathDelay, selected, lit(event.latencyBps ?? 10000)])"],
		["charge", "p.times(load.get(r.id) ?? lit(0),lit(r.unitMicros))"],
		["peak", "p.peak(v,delay)"],
		["maximum", "p.peak(s.delay,latency)"],
	] as const) {
		const statement = parse(source).statements[0];
		ok(statement && ts.isExpressionStatement(statement));
		const expression = statement.expression;
		const original = holes.get("$" + site);
		ok(original);
		deepStrictEqual(emit(expression), emit(original), site);
		throws(() => scoped(site, expression), { name: "AssertionError" }, site);
	}
	const lines = ["(set-logic ALL)"];
	for (const x of new Set([
		...registers.values(),
		...literals.values(),
		...times.values(),
	])) {
		lines.push(`(declare-const ${x} Int)(assert (>= ${x} 0))`);
	}
	for (const x of ["served", "moved", "chosen", "eligible", "reserved"]) {
		lines.push(`(assert (<= ${x} 1))`);
	}
	const declarations = lines.join("\n");
	const terms = new Map<string, string>();
	const answers: string[] = [];
	for (const [id, spec] of Object.entries(obligations)) {
		const node = holes.get(`$${id}`);
		ok(node, id);
		holes.delete(`$${id}`);
		const term = id === "stale" ? clock(node) : scoped(id, node);
		terms.set(id, term);
		lines.push(
			`(define-fun term_${id} () ${id === "stale" ? "Bool" : "Int"} ${term})`,
		);
		const mutant = id === "stale" ? `(not ${term})` : `(+ 1 ${term})`;
		lines.push(`(push)(assert (distinct ${term} ${spec}))(check-sat)(pop)
(push)(assert (distinct ${mutant} ${spec}))(check-sat)(pop)`);
		answers.push("unsat", "sat");
	}
	const baselineGuard = admissionProof(holes, terms.get("admission"));
	deepStrictEqual(holes.size, 0);
	const collections = read("Collections.smt2");
	lines.push("(push)", collections, "(pop)");
	answers.push("sat", "unsat");
	for (const term of [
		"term_select",
		"term_load",
		"term_reserve",
		"term_expected",
		"term_risk",
		"term_peak",
		"term_maximum",
	]) {
		lines.push("(push)", collections.replace(term, `(+ 1 ${term})`), "(pop)");
		answers.push("sat", "sat");
	}
	const hops = read("HopFold.smt2");
	function checkHops(proof: string, usage: string, delay: string) {
		lines.push(
			"(push)",
			proof.replaceAll(
				"(check-sat)",
				"(check-sat-using (then (using-params simplify :som true) solve-eqs smt))",
			),
			"(pop)",
		);
		answers.push("sat", usage, delay);
	}
	checkHops(hops, "unsat", "unsat");
	answers.push("sat", "sat", "sat");
	const prefix = hops.slice(0, hops.indexOf("(push)(assert"));
	for (const term of ["term_load", "term_reserve", "term_charge"])
		checkHops(prefix.replace(term, `(+ 1 ${term})`), "sat", "unsat");
	for (const term of [
		"term_hop",
		"term_latency",
		"term_deadline",
		"term_recover",
	])
		checkHops(prefix.replace(term, `(+ 1 ${term})`), "unsat", "sat");
	const result = execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:60"], {
		encoding: "utf8",
		input: lines.join("\n"),
	});
	deepStrictEqual(result.trim().split(/\s+/), answers);
	const selection = terms.get("select");
	ok(selection);
	const grouped = read("GroupedFolds.smt2").replace("@selected", selection);
	function checkGroups(input: string) {
		return execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:30"], {
			input,
			encoding: "utf8",
		}).trim();
	}
	deepStrictEqual(checkGroups(grouped), "sat\nunsat\nunsat\nsat\nsat\nsat");
	for (const [from, to] of [
		[selection, "served"],
		["(= selected 1)", "(= selected 0)"],
		["(store assignments slot position)", "(store assignments slot 0)"],
		["(store owners slot demands)", "(store owners slot 0)"],
		["(+ emitted (prefix position))", "emitted"],
		["(+ slot (ite visible 1 0))", "(+ slot 1)"],
	] as const)
		deepStrictEqual(
			checkGroups(grouped.replace(from, to)).split("\n")[2],
			"sat",
			from,
		);
	for (const [from, to] of [
		["(+ emitted (prefix width))", "(+ emitted width)"],
		["(* valid term)", "term"],
		["(+ detection (+ elapsed hop))", "(+ elapsed hop)"],
		["(+ charges (+ moves move))", "(+ moves move)"],
		["(peak (peak reserved viaHop) viaVoter)", "(peak reserved viaHop)"],
	] as const)
		deepStrictEqual(
			checkGroups(grouped.replace(from, to)).split("\n")[1],
			"sat",
			from,
		);
	console.log(
		"Demand groups preserve projection bounds, reservation, timing, charge and validity folds",
	);

	const operands = read("Induction.smt2") + read("Operand.smt2");
	deepStrictEqual(checkGroups(operands), "unsat\nsat\nsat\nsat");
	for (const [from, to] of [
		["(ite literalOperand n left)", "(ite literalOperand constant left)"],
		["(select expected left)", "left"],
		["(store actual n constant)", "(store actual n n)"],
		["(ite literalOperand (+ n 1) n)", "n"],
	] as const) {
		ok(operands.includes(from), from);
		deepStrictEqual(
			checkGroups(operands.replace(from, to)).split("\n")[0],
			"sat",
			from,
		);
	}
	for (const source of [
		"lit(served)",
		"p.times(units, r.unitMicros)",
		"p.peak(0, selected)",
		"lit(lit(eligible))",
		"lit(9007199254740993)",
		"p.plus(served, pick) - 0",
		"p.all([served, d.units])",
	]) {
		const statement = parse(source).statements[0];
		ok(statement && ts.isExpressionStatement(statement));
		throws(
			() => emit(statement.expression),
			{ name: "AssertionError" },
			source,
		);
	}
	console.log(
		"Compiler operands distinguish immediate values from earlier register addresses",
	);

	const inputWidths = read("InputWidths.smt2");
	const boundary = inputWidths.indexOf("(push)");
	ok(boundary > 0);
	const demandSlots =
		inputWidths.slice(0, boundary).replace("QF_AUFLIA", "ALL") +
		read("DemandSlots.smt2");
	deepStrictEqual(checkGroups(demandSlots), "unsat\nsat\nsat\nsat\nsat");
	for (const [from, to] of [
		["(assert (preserved widths count))", ""],
		["(ite required 0 1)", "0"],
		["(+ first demandIndex)", "first"],
		["(select pathCounts demandIndex)", "(select pathCounts 0)"],
		["(store widths count width)", "(store widths n width)"],
		["(store owners count n)", "(store owners count count)"],
		["(ite input count (- 1))", "(ite input n (- 1))"],
		["(ite input (+ count 1) count)", "count"],
		["(= eventIndex 0) required", "(= eventIndex 0) true"],
		[
			"(= start (+ (* eventIndex demands) priorOptional))",
			"(= start (* eventIndex demands))",
		],
	] as const) {
		const step = demandSlots.slice(0, demandSlots.indexOf("(check-sat)"));
		ok(step.includes(from), from);
		deepStrictEqual(
			checkGroups(step.replace(from, to) + "(check-sat)"),
			"sat",
			from,
		);
	}
	console.log(
		"Every compiled demand uses its event-specific slot and preserves the baseline width across optional event gates",
	);
	const congestionTerms = (file: string) =>
		read(file).replace(/@(\w+)/g, (_, key: string) => {
			const term = terms.get(key);
			ok(term, key);
			return term;
		});
	const congestion = congestionTerms("Congestion.smt2");
	const congestionCheck = (script: string) =>
		checkGroups(
			declarations +
				"\n" +
				script.replaceAll(
					"(check-sat)",
					"(check-sat-using (then (using-params simplify :som true) solve-eqs smt))",
				),
		);
	deepStrictEqual(congestionCheck(congestion), "sat\nunsat\nsat\nsat");
	const congestionPrefix = congestion.slice(
		0,
		congestion.indexOf("(push)(assert"),
	);
	for (const [from, to] of [
		["(+ load extra)", "load"],
		["(hopAt x)", "(hopAt load)"],
		["(* visits (hopAt x))", "(hopAt x)"],
		["(costAt total)", "(costAt load)"],
		["(fitsAt total)", "(fitsAt load)"],
		["(timely total)", "(timely load)"],
	] as const) {
		ok(congestionPrefix.includes(from), from);
		deepStrictEqual(
			congestionCheck(congestionPrefix.replaceAll(from, to)),
			"sat\nsat",
			from,
		);
	}
	console.log(
		"Shared load increases preserve exact price and latency deltas and cannot restore lost capacity or deadline feasibility",
	);
	const congestionEvent = congestionTerms("CongestionEvent.smt2");
	deepStrictEqual(
		congestionCheck(congestionEvent),
		"sat\nunsat\nsat\nsat\nsat",
	);
	const eventPrefix = congestionEvent.slice(
		0,
		congestionEvent.indexOf("(push)(assert"),
	);
	for (const [from, to] of [
		["(+ load added)", "load"],
		["(eventAt afterCash)", "(eventAt beforeCash)"],
		["(scoreAt afterCash)", "(scoreAt beforeCash)"],
		["(passes bill)", "(passes oldBill)"],
		["(= (passes bill) 1)", "(or (= weight 0) (= (passes bill) 1))"],
		["(< (- budget oldBill) delta)", "(<= (- budget oldBill) delta)"],
	] as const) {
		ok(eventPrefix.includes(from), from);
		deepStrictEqual(
			congestionCheck(eventPrefix.replaceAll(from, to)),
			"sat\nsat",
			from,
		);
	}
	console.log(
		"Additional shared load changes the weighted score exactly and can exhaust the hard cap even at zero probability",
	);
	const prefixEnd = congestion.indexOf("(check-sat)");
	ok(prefixEnd > 0);
	const loadLimit =
		congestion.slice(0, prefixEnd) + congestionTerms("LoadLimit.smt2");
	deepStrictEqual(
		congestionCheck(loadLimit),
		"sat\nunsat\nunsat\nsat\nsat\nsat",
	);
	const limitClaim = loadLimit.slice(0, loadLimit.indexOf("(push)(assert"));
	for (const [from, to, slot] of [
		["(invoice x)", "(invoice load)", 1],
		["(timely x)", "(timely load)", 1],
		["(fitsAt x)", "(fitsAt load)", 1],
		["(div space 10000)", "(div space 9999)", 2],
		["(limit cashLeft rate", "(limit cashLeft 0", 2],
		["(limit timeLeft slope", "(limit timeLeft 0", 2],
		["(= price 0) cap", "(= price 0) 0", 2],
		["(div slack price)", "(div (+ slack 1) price)", 2],
	] as const) {
		ok(limitClaim.includes(from), from);
		deepStrictEqual(
			congestionCheck(limitClaim.replaceAll(from, to)).split("\n")[slot],
			"sat",
			from,
		);
	}
	console.log(
		"The tightest remaining capacity, deadline and budget limit is the maximum feasible increase in shared load",
	);
	verified = () => ({ declarations, baselineGuard, terms: new Map(terms) });
	return verified();
}
