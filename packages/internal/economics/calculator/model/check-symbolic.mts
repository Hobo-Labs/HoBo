import { all, any, choose, equal, implies, problem } from "./terms.mts";
import { covers, tailInterval } from "./verify-commercial.mts";
import { stageCount } from "./verify-comparison.mts";

const stages = problem();
const integer = () => stages.fresh("Int");
const owned = integer(),
	n = integer(),
	lower = integer(),
	upper = integer();
stages.requireTerm(
	`(and (>= ${owned} 0) (>= ${n} 0) (>= ${lower} 0) (> ${upper} ${lower}))`,
);
stages.check("stage domain", "true", "sat");
for (const end of [upper, undefined]) {
	const before = stageCount(owned, n, lower, end);
	const after = stageCount(owned, `(+ ${n} 1)`, lower, end);
	const index = `(+ ${owned} ${n})`;
	const applies = all(
		`(>= ${index} ${lower})`,
		end ? `(< ${index} ${end})` : "true",
	);
	stages.check(
		"stage recurrence",
		any([
			`(distinct ${stageCount(owned, "0", lower, end)} 0)`,
			`(distinct (- ${after} ${before}) ${choose(applies, "1")})`,
		]),
		"unsat",
	);
	stages.check(
		"off by one counterexample",
		all(equal(index, lower), equal(`(- ${after} ${before})`, "1")),
		"sat",
	);
}
stages.check(
	"arbitrary stage split",
	`(distinct ${stageCount(owned, n, lower)} (+ ${stageCount(owned, n, lower, upper)} ${stageCount(owned, n, upper)}))`,
	"unsat",
);

const ranks = problem();
const weight = ranks.fresh("Real"),
	prefix = ranks.fresh("Real"),
	mass = ranks.fresh("Real");
ranks.requireTerm(`(and (> ${weight} 0) (>= ${prefix} 0) (> ${mass} 0))`);
const interval = tailInterval(mass, prefix, weight);
const next = `(+ ${prefix} ${weight})`;
ranks.check(
	"boundary counterexample for strict rank",
	all(equal(prefix, mass), interval.boundary),
	"sat",
);
ranks.check(
	"telescoping tail mass and unique boundary",
	any([
		`(distinct (+ (smaller ${prefix} ${mass}) ${interval.share}) (smaller ${next} ${mass}))`,
		`(distinct (+ ${choose(`(> ${prefix} ${mass})`, "1")} ${choose(interval.boundary, "1")}) ${choose(`(> ${next} ${mass})`, "1")})`,
	]),
	"unsat",
);

const frontier = problem();
function vector() {
	const real = () => frontier.fresh("Real");
	const units = real();
	frontier.requireTerm(`(>= ${units} 0)`);
	return {
		expected: real(),
		worst: real(),
		tail: real(),
		percentile: real(),
		breach: real(),
		units,
		unit: real(),
		mass: "1",
	};
}
const a = vector(),
	b = vector(),
	c = vector();
const equivalent = all(
	...(["worst", "expected", "tail", "percentile", "breach"] as const).map((k) =>
		equal(a[k], b[k]),
	),
	equal(`(> ${a.units} 0)`, `(> ${b.units} 0)`),
	implies(`(> ${a.units} 0)`, equal(a.unit, b.unit)),
);
frontier.check(
	"missing unit cannot cover a measured outcome",
	all(equal(a.units, "0"), `(> ${b.units} 0)`, covers(b, a)),
	"sat",
);
frontier.check(
	"frontier replacement preserves coverage",
	`(not ${all(covers(a, a), implies(all(covers(a, b), covers(b, c)), covers(a, c)), equal(all(covers(a, b), covers(b, a)), equivalent))})`,
	"unsat",
);
console.log(
	stages.prove() + ranks.prove() + frontier.prove(),
	"symbolic purchase, risk and dominance obligations",
);
