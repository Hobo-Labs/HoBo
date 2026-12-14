import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { compile } from "../dist/compile.js";
import type { RoutePlan } from "../dist/index.js";
import {
	type Network,
	parseNetwork,
	type Resource,
	route,
	simulate,
	summarize,
} from "../dist/index.js";
import { interpret } from "../dist/program.js";
import { semantics } from "./instructions.mts";

const sum = (terms: string[]) => `(+ 0 ${terms.join(" ")})`;
const and = (terms: string[]) => `(and true ${terms.join(" ")})`;
const or = (terms: string[]) => `(or false ${terms.join(" ")})`;
const when = (condition: string, value: string | number) =>
	`(ite ${condition} ${value} 0)`;

function verify(input: Network, report = route(input)) {
	const n = parseNetwork(input);
	const model = compile(n);
	const stale = n.resources
		.filter((r) => r.observedAt > n.now || r.observedAt + n.maxAge < n.now)
		.map((r) => r.id);
	deepStrictEqual(model.stale, stale);
	if (stale.length) {
		deepStrictEqual(report, { status: "unknown", stale });
		return 0;
	}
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
	let count = 1n,
		rank = "0";
	function variable(width: number) {
		strictEqual(model.p.widths[slot], width);
		const id = `x${slot++}`;
		lines.push(
			`(declare-const ${id} Int)(assert (and (>= ${id} 0) (< ${id} ${width})))`,
		);
		count = count > BigInt(n.limit) ? count : count * BigInt(width);
		rank = define(`(+ (* ${rank} ${width}) ${id})`);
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
					demand: d.id,
					path: path.id,
					recovery,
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
			serve,
			selections,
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
	strictEqual(model.scenarios.length, events.length);
	strictEqual(model.costs.length, events.length);
	deepStrictEqual([...model.reserve.keys()], [...active.keys()]);
	const allocations = model.scenarios.flatMap((s, k) => {
		const e = events[k];
		ok(e);
		strictEqual(s.id, n.events[k]?.id);
		strictEqual(s.allocations.length, e.selections.length);
		return [
			`(distinct ${reg(s.served)} ${when(e.serve, 1)})`,
			...s.allocations.flatMap((a, i) => {
				const p = e.selections[i];
				ok(p);
				strictEqual(a.demand, p.demand);
				strictEqual(a.path, p.path);
				return [
					`(distinct ${reg(a.selected)} ${when(p.selected, 1)})`,
					`(distinct ${reg(a.recovery)} ${p.recovery})`,
				];
			}),
		];
	});
	check("true", "sat");
	check(
		or([
			`(distinct ${and(guard)} (= ${reg(model.valid)} 1))`,
			...allocations,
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
	const complete = count <= BigInt(n.limit);
	lines.push(`(assert ${and(guard)})(assert (< ${rank} ${n.limit}))`);
	if (!report.plan) {
		strictEqual(report.status, complete ? "infeasible" : "unknown");
		ok("rejected" in report);
		check("true", "unsat");
	} else {
		strictEqual(report.status, complete ? "optimal" : "feasible");
		function numeric(value: string) {
			ok(/^\d+(\.\d{1,4})?$/.test(value));
			const [whole, part = ""] = value.split(".");
			return BigInt(whole ?? "") * 10000n + BigInt(part.padEnd(4, "0"));
		}
		function point(plan: RoutePlan) {
			ok(Number.isSafeInteger(plan.unavailableBps));
			return {
				cost: numeric(plan.expectedMicros),
				latency: numeric(plan.worstLatencyMs),
				risk: BigInt(plan.unavailableBps),
			};
		}
		const frontier = report.frontier;
		ok(frontier);
		deepStrictEqual(
			frontier.find(
				(f) =>
					JSON.stringify(f.choices) === JSON.stringify(report.plan?.choices),
			),
			report.plan,
		);
		const seen = new Set<string>();
		const covered = frontier.map((plan) => {
			strictEqual(plan.choices.length, slot);
			strictEqual(plan.scenarios.length, events.length);
			const values = point(plan);
			const summary = summarize(n, plan);
			strictEqual(summary.availabilityBps, 10000 - plan.unavailableBps);
			for (const [rank, latency] of [
				[9500, summary.p95Ms],
				[9900, summary.p99Ms],
			] as const) {
				let below = 0,
					atOrBelow = 0;
				for (const [i, s] of plan.scenarios.entries()) {
					const mass = events[i]?.weight;
					ok(mass !== undefined);
					if (
						s.served &&
						(latency === "outage" || numeric(s.latencyMs) < numeric(latency))
					)
						below += mass;
					if (
						latency === "outage" ||
						(s.served && numeric(s.latencyMs) <= numeric(latency))
					)
						atOrBelow += mass;
				}
				ok(below < rank && rank <= atOrBelow);
			}
			const key = axes.map((a) => values[a]).join("/");
			ok(!seen.has(key));
			seen.add(key);
			const witness = plan.choices.map((v, i) => {
				ok(Number.isSafeInteger(v));
				return `(= x${i} ${v})`;
			});
			for (const a of axes) witness.push(`(= ${scores[a]} ${values[a]})`);
			deepStrictEqual(
				plan.reserved,
				n.resources
					.filter((r) => plan.reserved.includes(r.id))
					.map((r) => r.id),
			);
			for (const [id, terms] of active)
				witness.push(`(= ${or(terms)} ${plan.reserved.includes(id)})`);
			for (const [i, e] of events.entries()) {
				const s = plan.scenarios[i];
				ok(s);
				strictEqual(s.event, n.events[i]?.id);
				strictEqual(s.routes.length, s.served ? n.demands.length : 0);
				ok(/^\d+$/.test(s.cashMicros));
				ok(s.served === true || s.served === false);
				witness.push(
					`(= ${e.serve} ${s.served})`,
					`(= ${totals[i]} ${s.cashMicros})`,
					`(= ${e.delay} ${numeric(s.latencyMs)})`,
				);
				for (const [j, r] of s.routes.entries()) {
					strictEqual(r.demand, n.demands[j]?.id);
					const p = e.selections.find(
						(x) => x.demand === r.demand && x.path === r.path,
					);
					ok(p);
					strictEqual(BigInt(r.recoveryMs), p.recovery);
					witness.push(p.selected);
				}
			}
			check(and(witness), "sat");
			const le = axes.map((a) => `(<= ${scores[a]} ${values[a]})`);
			const lt = axes.map((a) => `(< ${scores[a]} ${values[a]})`);
			check(and([...le, or(lt)]), "unsat");
			return `(not ${or(lt)})`;
		});
		check(
			`(< ${scores[n.objective]} ${point(report.plan)[n.objective]})`,
			"unsat",
		);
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
function verifyTrace(snapshots: Network[], dwell: number) {
	const trace = simulate(snapshots, dwell);
	strictEqual(trace.length, snapshots.length);
	let checks = 0;
	for (const [i, s] of snapshots.entries()) {
		const output = trace[i];
		ok(output);
		strictEqual(output.at, s.now);
		const replay = structuredClone(s);
		for (const d of replay.demands) {
			if (d.writer) continue;
			let last: string | undefined;
			let since = 0;
			for (let j = i - 1; j >= 0; j--) {
				const past = snapshots[j]?.demands.find((x) => x.id === d.id);
				if (!past || past.writer) break;
				const step = trace[j];
				ok(step);
				if (step.decision.status !== "optimal") continue;
				const path = step.decision.plan.scenarios[0]?.routes.find(
					(r) => r.demand === d.id,
				)?.path;
				ok(path);
				if (last !== undefined && path !== last) break;
				last = path;
				since = step.at;
			}
			if (last !== undefined && d.paths.some((p) => p.id === last)) {
				d.incumbent = last;
				d.lockedUntil = Math.max(d.lockedUntil ?? 0, since + dwell);
			}
		}
		checks += verify(replay, output.decision);
	}
	return checks;
}

if (paths[0] === "--trace") {
	const [, dwell, ...files] = paths;
	ok(files.length);
	console.log(
		verifyTrace(
			files.map((file) => parseNetwork(JSON.parse(readFileSync(file, "utf8")))),
			Number(dwell),
		),
		"trace obligations",
	);
} else if (paths.length) {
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
		const change: Network = {
			...input,
			objective: "latency",
			now: input.now + 1,
		};
		console.log(
			verifyTrace(
				[
					input,
					change,
					{ ...change, now: input.now + 5 },
					{ ...change, now: input.now + 10 },
				],
				10,
			),
			"trace obligations",
		);
		const result = route(input);
		ok(result.status === "optimal");
		throws(() => verify(input, { ...result, frontier: [] }), {
			name: "AssertionError",
		});
		variants.push(
			{ ...input, limit: 1 },
			{ ...input, limit: 1, budgetMicros: "0" },
			{ ...input, now: 1000 },
		);
		const damaged = structuredClone(result);
		damaged.frontier[0]?.scenarios[0]?.routes.splice(0);
		throws(() => verify(input, damaged), { name: "AssertionError" });
		console.log(
			variants.reduce((total, v) => total + verify(v), 0),
			"routing obligations and rejected mutations",
		);
	}
}
