export const modelHost = "model.hobo.internal";

export const providerNames = {
	kilo: "Kilo",
	openrouter: "OpenRouter",
	vercel: "Vercel",
	anthropic: "Anthropic",
	openai: "OpenAI",
} as const;
export type ProviderTag = keyof typeof providerNames;

export const harnesses = {
	pi: { name: "Pi", port: 4313 },
	fx: { name: "fx", port: 4314 },
	opencode: { name: "OpenCode", port: 4315 },
} as const;
export type HarnessId = keyof typeof harnesses;

export const harnessesFor = {
	kilo: [],
	openrouter: ["pi"],
	vercel: ["pi", "fx", "opencode"],
	anthropic: ["pi", "opencode"],
	openai: ["pi", "opencode"],
} as const satisfies Record<ProviderTag, readonly HarnessId[]>;

export const isProviderTag = (tag: string): tag is ProviderTag =>
	Object.hasOwn(providerNames, tag);
export const isHarnessId = (id: string): id is HarnessId =>
	Object.hasOwn(harnesses, id);

export type ModelConnection = {
	tag: ProviderTag;
	model: string;
	key?: string;
	free?: boolean;
	endpoint?: string;
	harness?: HarnessId;
};
export const keylessServer = (key: string | undefined, endpoint: string) =>
	key === "local" &&
	["127.0.0.1", "[::1]", "localhost"].includes(new URL(endpoint).hostname);
export type InferenceTarget = "browser" | ProviderTag;
export type InferenceRoute = { tag: "browser" } | ModelConnection;
export type ModelReport = {
	answered?: InferenceTarget;
	answers: Partial<Record<InferenceTarget, number>>;
	busy: InferenceTarget[];
};
export const noReport: ModelReport = { answers: {}, busy: [] };

export type ModelRoute = {
	harness?: HarnessId;
	tag: ProviderTag;
	model: string;
};

export const routeId = ({ harness, tag, model }: ModelRoute) =>
	[...(harness ? [harness] : []), tag, model].join("/");

export function parseRoute(id: string): ModelRoute | undefined {
	const [first = "", ...rest] = id.split("/");
	const harness = isHarnessId(first) ? first : undefined;
	const [tag = "", ...name] = harness ? rest : [first, ...rest];
	const model = name.join("/");
	if (!isProviderTag(tag) || !model) return undefined;
	const offered: readonly HarnessId[] = harnessesFor[tag];
	if (harness && !offered.includes(harness)) return undefined;
	return { harness, tag, model };
}
