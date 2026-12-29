export type Difficulty = "light" | "standard" | "advanced" | "frontier";
export type Category = "knowledge" | "transform" | "math" | "code" | "analysis";

const budgets = {
	light: { expectedOutput: 24, limit: 96 },
	standard: { expectedOutput: 96, limit: 256 },
	advanced: { expectedOutput: 384, limit: 1024 },
	frontier: { expectedOutput: 1024, limit: 2048 },
};

export function classifyTask(prompt: string) {
	const text = prompt.toLowerCase().trim();
	const code =
		/\b(code|debug|implement|refactor|bug|sql|python|javascript|typescript|function|algorithm|repo|repository|api|compiler|class method|unit tests?|stack trace|distributed systems?|patch|runtime|database|programming|consensus protocol|linearizability)\b|```/u.test(
			text,
		);
	const transform =
		/\b(translate|summari[sz]e|extract|rewrite|format|classify|rephrase|convert|capitalize|parse)\b/u.test(
			text,
		);
	const math =
		/\b(solve|integral|calculate|equation|theorem|prove|proof|derivative|probability|geometry)\b|\d\s*[-+*/×]\s*\d/u.test(
			text,
		);
	const analysis =
		/\b(analy[sz]e|compare|design|evaluate|trade-?offs?|synthesi[sz]e|explain|why|plan|recommend|argue|critique)\b/u.test(
			text,
		);
	const category: Category = code
		? "code"
		: transform
			? "transform"
			: math
				? "math"
				: analysis
					? "analysis"
					: "knowledge";
	const frontier =
		/\b(prove|proof|formally verify|derive from first principles|novel algorithm|consensus protocol|distributed consensus|linearizability|frontier|hardest|smartest model)\b/u.test(
			text,
		);
	const difficult =
		/\b(debug|refactor|diagnose|optimi[sz]e|architecture|race condition|concurrent|distributed|deadlock|complexity|multi-step|rigorous|step.by.step|root cause|integral|parallelism|trade-?offs?|invariants?)\b/u.test(
			text,
		);
	const steps = text
		.split(/\b(?:then|and|also|finally|while)\b|[;\n]/u)
		.filter((x) => x.trim()).length;
	const complex = difficult || steps >= 3 || text.length > 1200;
	const tier: Difficulty =
		frontier || (difficult && steps >= 4)
			? "frontier"
			: complex
				? "advanced"
				: code ||
						analysis ||
						math ||
						text.length > 100 ||
						steps > 1 ||
						/\b(write|create|draft|generate|summari[sz]e)\b/u.test(text)
					? "standard"
					: "light";
	return { category, tier, ...budgets[tier] };
}
export type Task = ReturnType<typeof classifyTask>;
