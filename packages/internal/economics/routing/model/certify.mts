import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { compile } from "../dist/compile.js";
import {
	type Network,
	parseNetwork,
	type Resource,
	route,
} from "../dist/index.js";
import { evaluate, interpret } from "../dist/program.js";
import { project } from "../dist/solver.js";
import { semantics } from "./instructions.mts";

const sum = (terms: string[]) => `(+ 0 ${terms.join(" ")})`;
const and = (terms: string[]) => `(and true ${terms.join(" ")})`;
const or = (terms: string[]) => `(or false ${terms.join(" ")})`;
const when = (condition: string, value: string | number) =>
	`(ite ${condition} ${value} 0)`;

function verify(input: Network, report = route(input)) {
	const n = parseNetwork(input);
	const model = compile(n);
	const lines = [
		"(set-logic QF_NIA)",
		"(define-fun max2 ((x Int)(y Int)) Int (ite (< x y) y x))",
	];
	const answers: string[] = [];
	function check(predicate: string, answer: "sat" | "unsat") {
		lines.push(`(push)(assert ${predicate})(check-sat)(pop)`);
		answers.push(answer);
	}
	let serial = 0;
	function define(expr: string) {
		const id = `t${serial++}`;
		lines.push(`(define-fun ${id} () Int ${expr})`);
		return id;
	}
	let slot = 0;
	function variable(width: number) {
		strictEqual(model.p.widths[slot], width);
		const id = `x${slot++}`;
		lines.push(
			`(declare-const ${id} Int)(assert (and (>= ${id} 0) (< ${id} ${width})))`,
		);
		return id;
	}
	const guard: string[] = [];
	const active = new Map(n.resources.map((r) => [r.id, [] as string[]]));
	const baseline = new Map<string, string>();
	const events = n.events.map((event, k) => {
		const serve = event.required ? "true" : `(= ${variable(2)} 1)`;
		const available = (r: Resource) =>
			r.healthy && !event.failed?.some((f) => r.domains.includes(f));
		const selections = n.demands.flatMap((d) => {
			const choice = variable(d.paths.length);
			if (!k) baseline.set(d.id, choice);
			const paths = d.paths.map((path, i) => {
				const selected = and([serve, `(= ${choice} ${i})`]);
				const members = n.resources.filter((r) => path.voters?.includes(r.id));
				const hops = path.hops.map((id) => {
					const r = n.resources.find((r) => r.id === id);
					ok(r);
					return r;
				});
				for (const r of [...members, ...hops]) active.get(r.id)?.push(selected);
				const recovery =
					BigInt(event.detectionMs) +
					hops.reduce((v, r) => v + BigInt(r.recoveryMs), 0n);
				const incumbent = d.paths.find((x) => x.id === d.incumbent);
				const held =
					(!k || d.writer) &&
					incumbent &&
					(d.lockedUntil ?? 0) > n.now &&
					n.resources
						.filter((r) => incumbent.hops.includes(r.id))
						.every(available);
				if (
					hops.some((r) => !available(r)) ||
					[...hops, ...members].some((r) => !n.regions.includes(r.region)) ||
					members.filter(available).length < (d.quorum ?? 0) ||
					recovery > n.rtoMs ||
					(held && d.incumbent !== path.id) ||
					(d.writer &&
						(!path.fenced ||
							path.lagMs === undefined ||
							path.lagMs > n.rpoMs ||
							(path.epoch ?? 0) <= (d.epoch ?? 0)))
				)
					guard.push(`(not ${selected})`);
				const changed = k
					? `(distinct ${choice} ${baseline.get(d.id)})`
					: String(!!d.incumbent && d.incumbent !== path.id);
				return {
					selected,
					hops,
					units: d.units,
					limit: d.maxLatencyMs,
					move: when(and([selected, changed]), d.movementMicros ?? 0),
				};
			});
			return paths;
		});
		const load = new Map(
			n.resources.map((r) => {
				const amount = define(
					sum(
						selections.map((s) =>
							when(
								s.selected,
								String(
									BigInt(s.units) *
										BigInt(s.hops.filter((h) => h === r).length),
								),
							),
						),
					),
				);
				guard.push(
					`(<= ${amount} ${(BigInt(r.capacity) * BigInt(event.capacityBps ?? 10000)) / 10000n})`,
				);
				return [r.id, amount];
			}),
		);
		const delays = selections.map((s) => {
			const latency = define(
				when(
					s.selected,
					`(* ${event.latencyBps ?? 10000} ${sum(s.hops.map((h) => `(+ ${h.latencyMs} (* ${h.queueMsPerUnit ?? 0} ${load.get(h.id)}))`))})`,
				),
			);
			guard.push(`(<= ${latency} ${BigInt(s.limit) * 10000n})`);
			return latency;
		});
		return {
			weight: event.probabilityBps,
			loss: when(`(not ${serve})`, event.probabilityBps),
			delay: delays.reduce((a, b) => `(max2 ${a} ${b})`, "0"),
			usage: sum([
				...selections.map((s) => s.move),
				...n.resources.map((r) => `(* ${r.unitMicros} ${load.get(r.id)})`),
			]),
		};
	});
	strictEqual(slot, model.p.widths.length);
	const fixed = define(
		sum(
			n.resources.map((r) => when(or(active.get(r.id) ?? []), r.fixedMicros)),
		),
	);
	const totals = events.map((e) => define(`(+ ${fixed} ${e.usage})`));
	const risk = define(sum(events.map((e) => e.loss)));
	const scores = {
		cost: define(sum(events.map((e, i) => `(* ${e.weight} ${totals[i]})`))),
		latency: define(events.reduce((a, b) => `(max2 ${a} ${b.delay})`, "0")),
		risk,
	};
	guard.push(
		`(>= (- 10000 ${risk}) ${n.availabilityBps})`,
		...totals.map((v) => `(<= ${v} ${BigInt(n.budgetMicros)})`),
	);
	const apply = (op: keyof typeof semantics) => (a: string, b: string) =>
		define(`(let ((a ${a})(b ${b})) ${semantics[op]})`);
	const reg = interpret<string>(model.p.code, {
		literal: String,
		input: (index, width) => {
			strictEqual(width, model.p.widths[index]);
			return `x${index}`;
		},
		plus: apply("plus"),
		times: apply("times"),
		within: apply("within"),
		equal: apply("equal"),
		peak: apply("peak"),
	});
	const axes = ["cost", "latency", "risk"] as const;
	check("true", "sat");
	check(
		or([
			`(distinct ${and(guard)} (= ${reg(model.valid)} 1))`,
			...axes.map((a) => `(distinct ${reg(model.scores[a])} ${scores[a]})`),
			...model.costs.map((v, i) => `(distinct ${reg(v)} ${totals[i]})`),
			...model.scenarios.map(
				(s, i) => `(distinct ${reg(s.delay)} ${events[i]?.delay})`,
			),
			...Array.from(
				model.reserve,
				([id, v]) => `(distinct (= ${reg(v)} 1) ${or(active.get(id) ?? [])})`,
			),
		]),
		"unsat",
	);
	lines.push(`(assert ${and(guard)})`);
	if (report.status === "infeasible") check("true", "unsat");
	else {
		ok(
			report.status === "optimal",
			"complete certificate requires a finished search with fresh evidence",
		);
		for (const plan of [report.plan, ...report.frontier]) {
			strictEqual(plan.choices.length, slot);
			ok(
				report.frontier.some(
					(f) =>
						f.choices.length === plan.choices.length &&
						f.choices.every((x, i) => x === plan.choices[i]),
				),
			);
			deepStrictEqual(project(model, plan.choices), plan);
			const read = evaluate(model.p.code, plan.choices);
			function numeric(value: string) {
				ok(/^\d+(\.\d{1,4})?$/.test(value));
				const [whole, part = ""] = value.split(".");
				return BigInt(whole ?? "") * 10000n + BigInt(part.padEnd(4, "0"));
			}
			strictEqual(numeric(plan.expectedMicros), read(model.scores.cost));
			strictEqual(numeric(plan.worstLatencyMs), read(model.scores.latency));
			strictEqual(BigInt(plan.unavailableBps), read(model.scores.risk));
			strictEqual(plan.scenarios.length, events.length);
			for (const [index, scenario] of plan.scenarios.entries()) {
				const event = n.events[index];
				ok(event);
				strictEqual(scenario.event, event.id);
				strictEqual(
					scenario.cashMicros,
					String(read(model.costs[index] ?? -1)),
				);
				strictEqual(
					numeric(scenario.latencyMs),
					read(model.scenarios[index]?.delay ?? -1),
				);
			}
			check(
				and([
					...plan.choices.map((v, i) => `(= x${i} ${v})`),
					...axes.map((a) => `(= ${scores[a]} ${read(model.scores[a])})`),
				]),
				"sat",
			);
		}
		const best = evaluate(
			model.p.code,
			report.plan.choices,
		)(model.scores[n.objective]);
		check(`(< ${scores[n.objective]} ${best})`, "unsat");
		const covered = report.frontier.map((plan) => {
			const read = evaluate(model.p.code, plan.choices);
			const le = axes.map((a) => `(<= ${scores[a]} ${read(model.scores[a])})`);
			const lt = axes.map((a) => `(< ${scores[a]} ${read(model.scores[a])})`);
			check(and([...le, or(lt)]), "unsat");
			return `(not ${or(lt)})`;
		});
		check(`(not ${or(covered)})`, "unsat");
	}
	const output = execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:90"], {
		input: lines.join("\n"),
		encoding: "utf8",
	});
	deepStrictEqual(output.trim().split(/\s+/), answers);
	return answers.length;
}
function mapNonEmpty<A, B>(
	[first, ...rest]: [A, ...A[]],
	convert: (value: A) => B,
): [B, ...B[]] {
	return [convert(first), ...rest.map(convert)];
}
const paths = process.argv.slice(2);
if (paths.length) {
	for (const path of paths)
		console.log(
			path,
			verify(parseNetwork(JSON.parse(readFileSync(path, "utf8")))),
		);
} else {
	const pact = JSON.parse(
		readFileSync(
			new URL("../contracts/pacts/network.pact.json", import.meta.url),
			"utf8",
		),
	);
	for (const item of pact.interactions) {
		const input = parseNetwork(item.request.body);
		const base = input.demands[0];
		const events = input.events;
		const variants: Network[] = [
			input,
			{ ...input, budgetMicros: "1" },
			{
				...input,
				objective: "latency",
				events: [{ ...events[0], probabilityBps: 10000, latencyBps: 12000 }],
			},
			{
				...input,
				objective: "risk",
				availabilityBps: 9900,
				events: [
					events[0],
					...events
						.slice(1)
						.map((e) => ({ ...e, required: false, capacityBps: 2000 })),
				],
			},
			{
				...input,
				demands: [
					{
						...base,
						incumbent: "west",
						lockedUntil: 110,
						movementMicros: "20",
					},
					{ ...base, id: "worker", units: 3 },
				],
				resources: mapNonEmpty(input.resources, (r) => ({
					...r,
					queueMsPerUnit: 2,
				})),
			},
			{
				...input,
				demands: [
					{
						...base,
						writer: "db",
						epoch: 1,
						quorum: 2,
						paths: mapNonEmpty(base.paths, (p) => ({
							...p,
							epoch: 2,
							fenced: true,
							lagMs: 50,
							voters: ["east", "west"],
						})),
					},
				],
				events: [
					events[0],
					...events.slice(1).map((e) => ({ ...e, required: false })),
				],
				availabilityBps: 9900,
			},
		];
		const result = route(input);
		ok(result.status === "optimal");
		throws(() => verify(input, { ...result, frontier: [] }), {
			name: "AssertionError",
		});
		throws(() => verify({ ...input, limit: 1 }), /complete certificate/);
		throws(() => verify({ ...input, now: 1000 }), /complete certificate/);
		console.log(
			variants.reduce((total, v) => total + verify(v), 0),
			"routing obligations and rejected mutations",
		);
	}
}
