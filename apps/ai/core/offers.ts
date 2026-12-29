import type { JsonValue } from "@hobo/core/json";
import {
	isJsonArray,
	isJsonNumber,
	isJsonObject,
	isJsonString,
} from "@hobo/core/json-value";
import {
	type Endpoints,
	freeProviders,
	modelId,
	nativeModels,
	type Offer,
	offersFresh,
	outputTokens,
	type Provider,
	providers,
} from "./catalog.js";

import { catalogPricing } from "./catalog-pricing.js";

function model(source: Provider, item: JsonValue): Offer[] {
	if (
		!isJsonObject(item) ||
		!isJsonString(item.id) ||
		!modelId.test(item.id) ||
		!isJsonObject(item.pricing) ||
		(source.tag === "kilo" && item.isFree !== true)
	)
		return [];
	const router = source.tag === "openrouter" || source.tag === "kilo";
	const features = router ? item.architecture : item.modalities;
	if (!isJsonObject(features) || (!router && item.type !== "language"))
		return [];
	const inputTypes = router ? features.input_modalities : features.input;
	const outputTypes = router ? features.output_modalities : features.output;
	const params = item.supported_parameters;
	const [tagged, tools] = router ? [params, "tools"] : [item.tags, "tool-use"];
	if (
		!isJsonArray(inputTypes) ||
		!inputTypes.includes("text") ||
		!isJsonArray(outputTypes) ||
		outputTypes.length !== 1 ||
		outputTypes[0] !== "text" ||
		!isJsonArray(params) ||
		!params.includes("max_tokens") ||
		/(:batch|-batch|-fast|:extended)$/u.test(item.id)
	)
		return [];
	const max =
		router && isJsonObject(item.top_provider)
			? item.top_provider.max_completion_tokens
			: item.max_tokens;
	if (isJsonNumber(max) && max < outputTokens) return [];
	const pricing = catalogPricing(item.pricing, router);
	if (
		!pricing ||
		(item.id.endsWith(":free") &&
			(pricing.input !== "0" ||
				pricing.output !== "0" ||
				"longContext" in pricing))
	)
		return [];
	const name = isJsonString(item.name)
		? item.name.replace(/^.{1,28}: /u, "")
		: item.id;
	const limits: Pick<Offer, "context" | "maxOutput"> = {};
	const context = router ? item.context_length : item.context_window;
	if (isJsonNumber(context)) limits.context = context;
	if (isJsonNumber(max)) limits.maxOutput = max;
	return [
		{
			...limits,
			id: item.id,
			tag: source.tag,
			provider: source.name,
			name: name.slice(0, 90),
			...pricing,
			source: {
				sourceUrl: source.endpoint.replace("/chat/completions", "/models"),
				fetchedAt: new Date().toISOString(),
			},
			canonical: isJsonString(item.canonical_slug)
				? item.canonical_slug
				: item.id,
			withoutTools: isJsonArray(tagged) && !tagged.includes(tools),
		},
	];
}
async function listed(fetcher: typeof fetch, source: Provider) {
	try {
		const response = await fetcher(
			source.endpoint.replace("/chat/completions", "/models"),
			{
				redirect: "error",
				credentials: "omit",
				referrerPolicy: "no-referrer",
				cache: "no-store",
				signal: AbortSignal.timeout(10000),
			},
		);
		if (!response.ok) return [];
		const body: JsonValue = await response.json();
		if (!isJsonObject(body) || !isJsonArray(body.data)) return [];
		const list = body.data.flatMap((row) => model(source, row));
		const ids = new Set<string>(),
			repeated = new Set<string>();
		for (const offer of list) {
			if (ids.has(offer.id)) repeated.add(offer.id);
			ids.add(offer.id);
		}
		return list
			.filter((offer) => !repeated.has(offer.id))
			.sort(
				(a, b) =>
					Number(b.id === source.initial) - Number(a.id === source.initial) ||
					a.name.localeCompare(b.name),
			);
	} catch {
		return [];
	}
}
const recent = new WeakMap<
	typeof fetch,
	Map<string, { at: number; list: Promise<Offer[]> }>
>();
function remembered(fetcher: typeof fetch, source: Provider, fresh: boolean) {
	const lists =
		recent.get(fetcher) ??
		new Map<string, { at: number; list: Promise<Offer[]> }>();
	recent.set(fetcher, lists);
	const hit = lists.get(source.tag);
	if (!fresh && hit && offersFresh(hit.at)) return hit.list;
	const entry = { at: Date.now(), list: listed(fetcher, source) };
	lists.set(source.tag, entry);
	void entry.list.then((list) => {
		if (!list.length && lists.get(source.tag) === entry)
			lists.delete(source.tag);
	});
	return entry.list;
}
export async function loadOffers(
	fetcher: typeof fetch = fetch,
	tags: string[] = providers.map((p) => p.tag),
	endpoints: Endpoints = {},
	fresh = false,
) {
	const lists = await Promise.all(
		[...providers, ...freeProviders].map(async (source) => {
			if (!tags.includes(source.tag)) return [];
			const override = endpoints[source.tag];
			if (override) return [override.model];
			if (source.tag === "openai" || source.tag === "anthropic")
				return nativeModels.filter((m) => m.tag === source.tag);
			return [...(await remembered(fetcher, source, fresh))];
		}),
	);
	return lists.flat();
}

export async function modelRates(fetcher: typeof fetch, ids: string[]) {
	const tags = ids.map((id) => id.split("/")[0] ?? "");
	const offers = await loadOffers(fetcher, tags);
	return new Map(offers.map((offer) => [offer.tag + "/" + offer.id, offer]));
}
