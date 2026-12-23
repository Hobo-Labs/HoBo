import {
	type InferenceRoute,
	type InferenceTarget,
	type ModelConnection,
	type ProviderTag,
	providerNames,
} from "./models.js";

export const inferenceTargets: readonly InferenceTarget[] = [
	"browser",
	"kilo",
	"openrouter",
	"vercel",
	"anthropic",
	"openai",
];
export const freeModels = {
	kilo: "kilo-auto/free",
	openrouter: "nvidia/nemotron-3-ultra-550b-a55b:free",
} as const;
export type FreeTag = keyof typeof freeModels;
export const firstModels = {
	...freeModels,
	vercel: "recursive/flint-v1.1",
};
export const firstNames = new Map<string, string>([
	[firstModels.kilo, "Free models"],
	[firstModels.openrouter, "Nemotron 3 Ultra"],
	[firstModels.vercel, "Flint 1.1"],
]);
export const hasFree = (tag: string): tag is FreeTag =>
	Object.hasOwn(freeModels, tag);
export const inferenceName = (target: InferenceTarget) =>
	target === "browser" ? "This browser" : providerNames[target];

const preferred = {
	id: "quality",
	title: "Prefer my selection",
	detail:
		"Start with the provider you picked. Switch to free models if it can’t answer.",
} as const;
export const inferenceRules = [
	preferred,
	{
		id: "free",
		title: "Free models only",
		detail: "Skip every model that charges your account.",
	},
	{
		id: "private",
		title: "Keep chats on this device",
		detail: "Only use SmolLM2 in this browser. Its answers are simpler.",
	},
] as const;
export type InferenceRule = (typeof inferenceRules)[number]["id"];
export const inferenceRule = (id: string | null | undefined): InferenceRule =>
	(inferenceRules.find((rule) => rule.id === id) ?? preferred).id;

export type InferenceState = {
	rule: InferenceRule;
	off: ReadonlySet<InferenceTarget>;
	primary?: ProviderTag;
	connections: ReadonlyMap<ProviderTag, ModelConnection>;
};

export function hold(target: InferenceTarget, state: InferenceState) {
	if (state.off.has(target)) return "Off";
	if (target === "browser") return undefined;
	if (state.rule === "private") return "Blocked";
	const connection = state.connections.get(target);
	if (hasFree(target)) return undefined;
	if (state.rule === "free" && !connection?.free) return "Blocked";
	return connection ? undefined : "Add key";
}

export function planInference(state: InferenceState): InferenceRoute[] {
	const chosen = (target: InferenceTarget) => {
		if (target === "browser") return undefined;
		const connection = state.connections.get(target);
		return connection?.free || state.rule !== "free" ? connection : undefined;
	};
	const rank = (target: InferenceTarget) =>
		target === state.primary
			? 0
			: target === "browser"
				? 3
				: chosen(target)
					? 1
					: 2;
	return inferenceTargets
		.filter((target) => !hold(target, state))
		.sort((a, b) => rank(a) - rank(b))
		.flatMap((target): InferenceRoute[] => {
			if (target === "browser") return [{ tag: target }];
			const connection = chosen(target);
			if (connection) return [connection];
			return hasFree(target)
				? [{ tag: target, model: freeModels[target] }]
				: [];
		});
}

export function saveInference(
	params: URLSearchParams,
	state?: Pick<InferenceState, "rule" | "off">,
) {
	params.delete("ai");
	params.delete("ai-off");
	if (!state) return;
	const { rule, off } = state;
	if (rule !== preferred.id) params.set("ai", rule);
	if (off.size) params.set("ai-off", [...off].join(","));
}

export function savedInference(params: URLSearchParams) {
	const off = params.get("ai-off")?.split(",") ?? [];
	return {
		rule: inferenceRule(params.get("ai")),
		off: new Set(inferenceTargets.filter((target) => off.includes(target))),
	};
}

export const savedRoutes = (query: string) =>
	planInference({
		...savedInference(new URLSearchParams(query)),
		connections: new Map(),
	});
export const defaultRoutes = savedRoutes("");
