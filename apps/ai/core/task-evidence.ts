import type { Offer } from "./catalog.js";
import type { Task } from "./task.js";

const openAI = "https://openai.com/index/gpt-4-1/";
const analysis = "https://artificialanalysis.ai/models/";
const profiles = new Map([
	[
		"openai/gpt-4.1-nano",
		{
			slug: "gpt-4-1-nano",
			mmlu: 80.1,
			instructions: 74.5,
			math: 29.4,
			code: 6.2,
			context: 20.33,
			reasoning: 3.75,
		},
	],
	[
		"openai/gpt-4o-mini",
		{
			slug: "gpt-4o-mini",
			mmlu: 82,
			instructions: 78.4,
			math: 8.6,
			code: 2.7,
			reasoning: 4.2,
		},
	],
	[
		"openai/gpt-4.1-mini",
		{
			slug: "gpt-4-1-mini",
			mmlu: 87.5,
			instructions: 84.1,
			math: 49.6,
			code: 31.6,
			context: 44,
			reasoning: 5.02,
		},
	],
	[
		"openai/gpt-4.1",
		{
			slug: "gpt-4-1",
			mmlu: 90.2,
			instructions: 87.4,
			math: 48.1,
			code: 52.9,
			context: 68.33,
			reasoning: 4.18,
		},
	],
	[
		"anthropic/claude-haiku-5.5",
		{
			slug: "claude-haiku-5-5",
			engineering: 34.34,
			context: 82.67,
			reasoning: 44.39,
		},
	],
	[
		"anthropic/claude-sonnet-5.5",
		{
			slug: "claude-sonnet-5-5",
			engineering: 66.16,
			context: 82.67,
			reasoning: 54.96,
		},
	],
	[
		"anthropic/claude-opus-5.5",
		{
			slug: "claude-opus-5-5",
			engineering: 59.09,
			context: 84.67,
			reasoning: 61.35,
		},
	],
]);

function identity(offer: Offer) {
	if (offer.tag === "anthropic")
		return "anthropic/" + offer.id.replace(/-5-5$/u, "-5.5");
	if (offer.tag === "openai") return "openai/" + offer.id;
	if (offer.tag === "vercel" || offer.tag === "openrouter") return offer.id;
	return "";
}
export function benchmark(offer: Offer, { category, tier }: Task) {
	const p = profiles.get(identity(offer));
	if (!p) return;
	const hard = tier === "advanced" || tier === "frontier";
	const source = analysis + p.slug;
	const measure = (
		name: string,
		percent: number | undefined,
		floor: number,
		url = source,
	) => (percent === undefined ? undefined : { name, percent, floor, url });
	if (category === "code")
		return hard
			? measure(
					"Terminal-Bench 4.1",
					p.engineering,
					tier === "frontier" ? 60 : 50,
				)
			: measure("Aider Polyglot (diff)", p.code, 5, openAI);
	if (
		tier === "frontier" ||
		(hard && (category === "math" || category === "knowledge"))
	)
		return measure(
			"Humanity's Last Exam",
			p.reasoning,
			tier === "frontier" ? 50 : 40,
		);
	if (category === "analysis" || hard)
		return measure("AA-LCR", p.context, hard ? 65 : 40);
	if (category === "math") return measure("AIME 2024", p.math, 20, openAI);
	if (category === "transform")
		return measure(
			"IFEval",
			p.instructions,
			tier === "light" ? 70 : 80,
			openAI,
		);
	return measure("MMLU", p.mmlu, tier === "light" ? 75 : 85, openAI);
}
