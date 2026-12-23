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

const everyTarget = {
	id: "all",
	title: "Use every target",
	detail: "Share chats across every target that’s ready. Skip any that’s busy.",
} as const;
export const inferenceRules = [
	everyTarget,
	{
		id: "free",
		title: "Free models only",
		detail: "Share chats across every target that’s free.",
	},
	{
		id: "private",
		title: "Keep chats on this device",
		detail: "Only use SmolLM2 in this browser. Its answers are simpler.",
	},
] as const;
export type InferenceRule = (typeof inferenceRules)[number]["id"];
export const inferenceRule = (id: string | null | undefined): InferenceRule =>
	(inferenceRules.find((rule) => rule.id === id) ?? everyTarget).id;

export type InferenceState = {
	rule: InferenceRule;
	off: ReadonlySet<InferenceTarget>;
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
	const ready = inferenceTargets.filter((target) => !hold(target, state));
	const remote = ready.flatMap((target): InferenceRoute[] => {
		if (target === "browser") return [];
		const connection = state.connections.get(target);
		if (connection && (connection.free || state.rule !== "free"))
			return [connection];
		return hasFree(target) ? [{ tag: target, model: freeModels[target] }] : [];
	});
	return ready.includes("browser") ? [...remote, { tag: "browser" }] : remote;
}

export function saveInference(
	params: URLSearchParams,
	state?: Pick<InferenceState, "rule" | "off">,
) {
	params.delete("ai");
	params.delete("ai-off");
	if (!state) return;
	const { rule, off } = state;
	if (rule !== everyTarget.id) params.set("ai", rule);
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
