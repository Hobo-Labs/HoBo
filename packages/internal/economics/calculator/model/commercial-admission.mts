import type { CommercialRequest } from "../dist/index.js";
import { all, any, choose, decimal, equal, problem, sum } from "./terms.mts";

export function firstFailure(prior: string, bad: string, code: string) {
	return choose(bad, choose(equal(prior, "0"), code, prior), prior);
}
export function certifyAdmission(r: CommercialRequest, reason?: string) {
	const p = problem();
	let result = "0";
	const errors = new Map<string, string>();
	function reject(message: string, condition: string) {
		const id = errors.get(message) ?? String(errors.size + 1);
		errors.set(message, id);
		result = p.term(firstFailure(result, condition, id), "Int");
	}
	function unique(keys: string[]) {
		const sorted = keys.slice().sort();
		reject(
			"duplicate commercial identifier",
			any(sorted.slice(1).map((item, i) => String(item === sorted[i]))),
		);
	}
	unique(r.scenarios.map((s) => s.id));
	unique(r.plans.map((plan) => plan.id));
	unique((r.measurements ?? []).map((m) => m.id));
	const clock = r.scenarios[0].frames;
	for (const s of r.scenarios) {
		reject(
			"scenarios require a common decision clock",
			any([
				String(s.frames.length !== clock.length),
				...s.frames.map((f, i) => `(distinct ${f.at} ${clock[i]?.at ?? 0})`),
			]),
		);
	}
	reject(
		"scenario probabilities must sum to 10000",
		`(distinct ${sum(r.scenarios.map((s) => String(s.probabilityBps)))} 10000)`,
	);
	reject(
		"breach risk requires a budget",
		all(
			String(r.budget === undefined),
			String(r.breachBps !== undefined || r.objective === "breach"),
		),
	);
	reject(
		"unit objective requires an outcome measure",
		String(r.objective === "unit" && r.outcome === undefined),
	);
	for (const plan of r.plans) {
		const seen = new Set<string>();
		const repeated = plan.decisions.some((group) =>
			group.rules.some((rule) => {
				if (seen.has(rule.id)) return true;
				seen.add(rule.id);
				return false;
			}),
		);
		reject("duplicate commercial identifier", String(repeated));
		unique((plan.tariffs ?? []).map((rate) => rate.dimension));
		for (const group of plan.decisions) {
			for (const rule of group.rules) {
				reject(
					"empty pricing window",
					`(<= ${rule.expires ?? 4294967296} ${rule.starts ?? 0})`,
				);
				reject(
					"invalid repeating window",
					any([
						String(
							(rule.cycleSeconds === undefined) !==
								(rule.activeSeconds === undefined),
						),
						`(> ${rule.activeSeconds ?? 0} ${rule.cycleSeconds ?? 0})`,
					]),
				);
			}
		}
	}
	for (const scenario of r.scenarios) {
		const last = new Map<string, number>(),
			missing = new Map<string, number>();
		let previous = -1;
		for (const frame of scenario.frames) {
			reject(
				"frames must be strictly chronological",
				`(<= ${frame.at} ${decimal(previous)})`,
			);
			previous = frame.at;
			for (const s of frame.samples ?? []) {
				last.set(s.name, frame.at);
				if (s.key === undefined) missing.set(s.name, frame.at);
			}
			for (const m of r.measurements ?? []) {
				function present(index: Map<string, number>) {
					const stamp = index.get(m.source);
					return stamp === undefined
						? "false"
						: `(> ${stamp} (- ${frame.at} ${m.seconds ?? 1}))`;
				}
				const populated = present(last);
				reject(
					"percentile requires a rank and only applies to percentile meters",
					String(
						(m.aggregation === "percentile") !==
							(m.percentileBps !== undefined),
					),
				);
				if (m.multiple !== undefined)
					reject(
						"invalid rounding multiple",
						all(populated, equal(decimal(m.multiple), "0")),
					);
				else if (m.rounding !== undefined)
					reject("rounding requires a multiple", populated);
				if (m.aggregation === "unique")
					reject("missing identity for unique meter", present(missing));
				if (m.aggregation === "latest")
					reject(
						`missing market observation: ${m.source}`,
						`(not ${populated})`,
					);
				if (m.aggregation === "percentile")
					reject("empty percentile sample", `(not ${populated})`);
			}
		}
	}
	const expected = reason === undefined ? "0" : errors.get(reason);
	if (expected === undefined)
		throw new RangeError(`uncertified commercial error: ${reason}`);
	p.check("admission exists", "true", "sat");
	p.check(
		"first commercial rejection",
		`(distinct ${result} ${expected})`,
		"unsat",
	);
	return p.prove();
}
