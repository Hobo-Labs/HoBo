import {
	formatDecimal,
	searchConfigurations,
} from "@hobo/economics-calculator";
import type { Network } from "./_generated/cue/data_models/types.js";
import { compile } from "./compile.js";
import { evaluate } from "./program.js";

export { parseNetwork } from "./_generated/cue/data_models/parse.js";
export type {
	Demand,
	Event,
	Network,
	Path,
	Resource,
} from "./_generated/cue/data_models/types.js";

type Model = ReturnType<typeof compile>;
export function project(model: Model, choices: number[]) {
	const read = evaluate(model.p.code, choices);
	const scaled = (key: number) =>
		formatDecimal({ coefficient: read(key), scale: 4 })
			.replace(/0+$/, "")
			.replace(/\.$/, "");
	return {
		choices,
		expectedMicros: scaled(model.scores.cost),
		worstLatencyMs: scaled(model.scores.latency),
		unavailableBps: Number(read(model.scores.risk)),
		reserved: Array.from(model.reserve)
			.filter(([, key]) => read(key) > 0n)
			.map(([id]) => id),
		scenarios: model.scenarios.map((s, i) => ({
			event: s.id,
			served: read(s.served) === 1n,
			latencyMs: scaled(s.delay),
			cashMicros: String(read(model.costs[i] ?? -1)),
			routes: s.allocations
				.filter((a) => read(a.selected) === 1n)
				.map((a) => ({
					demand: a.demand,
					path: a.path,
					recoveryMs: Number(read(a.recovery)),
				})),
		})),
	};
}
type Candidate = { choices: number[]; values: bigint[] };
function dominates(a: Candidate, b: Candidate) {
	return a.values.every((v, i) => v <= (b.values[i] ?? -1n));
}
export function route(network: Network) {
	const m = compile(network);
	if (m.stale.length) return { status: "unknown", stale: m.stale } as const;
	const frontier: Candidate[] = [];
	const rejected = new Set<string>();
	const result = searchConfigurations(m.limit, (choose) => {
		const choices = m.p.widths.map((width) => choose(width));
		const read = evaluate(m.p.code, choices);
		if (!read(m.valid)) {
			for (const check of m.checks)
				if (!read(check.term)) rejected.add(check.rule);
			return undefined;
		}
		const candidate = { choices, values: Object.values(m.scores).map(read) };
		if (!frontier.some((f) => dominates(f, candidate))) {
			for (let i = frontier.length - 1; i >= 0; i--) {
				const other = frontier[i];
				if (other && dominates(candidate, other)) frontier.splice(i, 1);
			}
			frontier.push(candidate);
		}
		return { cost: read(m.scores[m.objective]), value: candidate };
	});
	const best =
		result.status === "optimal"
			? result.value
			: frontier.reduce<Candidate | undefined>(
					(prior, v) =>
						!prior ||
						evaluate(m.p.code, v.choices)(m.scores[m.objective]) <
							evaluate(m.p.code, prior.choices)(m.scores[m.objective])
							? v
							: prior,
					undefined,
				);
	if (!best)
		return {
			status: result.status === "infeasible" ? "infeasible" : "unknown",
			rejected: [...rejected],
		} as const;
	return {
		status: result.status === "optimal" ? "optimal" : "feasible",
		plan: project(m, best.choices),
		frontier: frontier.map((c) => project(m, c.choices)),
	} as const;
}
