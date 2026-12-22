import { guideElement } from "../../guide-element.js";
import {
	nativeModels,
	type Offer,
	offersFresh,
	providers,
} from "../../live/gateway/catalog.js";
import { providerEditor } from "../../live/gateway/editor.js";
import { chooseModel } from "./model-choice.js";
import {
	type HarnessId,
	harnesses,
	isProviderTag,
	type ModelConnection,
	type ProviderTag,
	providerNames,
	routeId,
} from "./models.js";

type Client = typeof import("../../live/gateway/index.js");

export function nodModels(root: HTMLElement, base: string) {
	const panel = guideElement<HTMLElement>(root, "[data-nod-models]");
	const note = guideElement<HTMLElement>(root, "[data-nod-note]");
	const title = guideElement(note, "strong");
	const detail = guideElement(note, "p");
	const first = [title.textContent, detail.textContent];
	const buttons = panel.querySelectorAll<HTMLButtonElement>("[data-nod-model]");
	const selected = new Map<ProviderTag, string>();
	const runner = new Map<ProviderTag, HarnessId>();
	let active: ProviderTag | undefined;
	let offers: Offer[] = nativeModels;
	let fetched = 0;
	const editor = providerEditor(root, {
		changed(tag, id, harness) {
			if (!isProviderTag(tag)) return;
			selected.set(tag, id);
			if (harness) runner.set(tag, harness);
			else runner.delete(tag);
			active = editor.keys[tag] ? tag : undefined;
			apply();
		},
		estimate: (offer) =>
			`$${offer.input} in and $${offer.output} out per 1M tokens. Nod sends its instructions with each message.`,
		note: "Your key stays in this tab. Reload to clear it.",
		needsKey: true,
	});
	const modelOf = (tag: ProviderTag) =>
		selected.get(tag) ??
		providers.find((provider) => provider.tag === tag)?.initial ??
		"";
	function connections(): ModelConnection[] {
		return providers.flatMap(({ tag }) => {
			const key = editor.keys[tag];
			return key
				? [
						{
							tag,
							key,
							model: modelOf(tag),
							endpoint: editor.endpoints[tag]?.url,
						},
					]
				: [];
		});
	}
	function apply() {
		const harness = active && runner.get(active);
		const model = active && modelOf(active);
		chooseModel({
			connections: connections(),
			selected:
				active && model ? routeId({ harness, tag: active, model }) : undefined,
		});
		for (const button of buttons) {
			const tag = button.dataset.nodModel ?? "";
			button.setAttribute("aria-pressed", String(tag === (active ?? "device")));
		}
		[title.textContent, detail.textContent] = active
			? [
					`${model} answers${harness ? ` through ${harnesses[harness].name}` : ""}`,
					`Your messages go to ${providerNames[active]} with your key. The key stays in this tab.`,
				]
			: first;
	}
	const usable = () => offers.filter(({ withoutTools }) => !withoutTools);
	async function refresh() {
		if (offersFresh(fetched)) return;
		editor.setOffers(usable(), true);
		try {
			const client: Client = await import(
				/* @vite-ignore */ `${base}gateway.mjs`
			);
			offers = await client.loadOffers();
			const complete = providers.every(({ tag }) =>
				offers.some((offer) => offer.tag === tag),
			);
			fetched = complete ? Date.now() : 0;
		} catch {}
		editor.setOffers(usable(), false);
	}
	for (const button of buttons)
		button.onclick = () => {
			const provider = providers.find(
				({ tag }) => tag === button.dataset.nodModel,
			);
			if (!provider) {
				active = undefined;
				return apply();
			}
			void refresh();
			editor.open(provider, modelOf(provider.tag), {
				custom: true,
				harness: runner.get(provider.tag),
			});
		};
}
