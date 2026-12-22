export const modelHost = "model.hobo.internal";

export const providerNames = {
	anthropic: "Anthropic",
	openai: "OpenAI",
	openrouter: "OpenRouter",
	vercel: "Vercel",
} as const;
export type ProviderTag = keyof typeof providerNames;

export const harnesses = {
	pi: { name: "Pi", port: 4313 },
	fx: { name: "fx", port: 4314 },
	opencode: { name: "OpenCode", port: 4315 },
} as const;
export type HarnessId = keyof typeof harnesses;

export const harnessesFor = {
	anthropic: ["pi", "opencode"],
	openai: ["pi", "opencode"],
	openrouter: ["pi"],
	vercel: ["pi", "fx", "opencode"],
} as const satisfies Record<ProviderTag, readonly HarnessId[]>;

export const isProviderTag = (tag: string): tag is ProviderTag =>
	Object.hasOwn(providerNames, tag);
export const isHarnessId = (id: string): id is HarnessId =>
	Object.hasOwn(harnesses, id);

export type ModelConnection = {
	tag: ProviderTag;
	model: string;
	key: string;
	endpoint?: string;
};
export type ModelChoice = {
	connections: ModelConnection[];
	selected?: string;
};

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
