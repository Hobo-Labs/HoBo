import { modelReport, modelRoutes } from "../browser/nod/model-choice.js";
import {
	firstModels,
	firstNames,
	freeModels,
	hasFree,
	hold,
	type InferenceRule,
	inferenceName,
	inferenceRule,
	inferenceRules,
	inferenceTargets,
	planInference,
	savedInference,
	saveInference,
} from "../browser/nod/model-plan.js";
import {
	harnesses,
	type InferenceRoute,
	type InferenceTarget,
	isProviderTag,
	type ModelConnection,
	type ModelReport,
	type ProviderTag,
} from "../browser/nod/models.js";
import type { DestinationDialog } from "../destination.js";
import { guideElement } from "../guide-element.js";
import type { RoutingRules } from "../routing-rules.js";
import {
	freeProviders,
	nativeModels,
	type Offer,
	offersFresh,
	openTerms,
	providers,
} from "./gateway/catalog.js";
import { providerEditor } from "./gateway/editor.js";

type Client = typeof import("./gateway/index.js");
const sources = [...freeProviders, ...providers];
const first = new Map<string, string>(Object.entries(firstModels));
const costless = ({ input, output }: Offer) =>
	Number(input) === 0 && Number(output) === 0;

export function inferenceControls(
	root: HTMLElement,
	dialog: DestinationDialog,
	base: string,
	changed: () => void,
) {
	const story = guideElement<HTMLElement>(root, "[data-story=nod]");
	const include = guideElement<HTMLInputElement>(
		root,
		"[name=include-provider]",
	);
	const map = guideElement<HTMLElement>(story, "[data-inference-map]");
	const forward = guideElement<HTMLElement>(map, "[data-pane=ai]");
	const back = guideElement<HTMLElement>(map, "[data-pane=deploy]");
	const still = window.matchMedia("(prefers-reduced-motion: reduce)");
	const pan = (left: number, next: HTMLElement) => {
		next.focus({ preventScroll: true });
		map.scrollTo({ left, behavior: still.matches ? "instant" : "smooth" });
	};
	forward.onclick = () => pan(map.scrollWidth, back);
	back.onclick = () => pan(0, forward);
	const connections = new Map<ProviderTag, ModelConnection>();
	const off = new Set<InferenceTarget>();
	let rule: InferenceRule = "quality";
	let primary: ProviderTag | undefined;
	let offers: Offer[] = [...nativeModels];
	let fetched = 0;
	let report: ModelReport = { failed: [] };

	const plan = (choice = rule) =>
		planInference({ rule: choice, off, primary, connections });
	const modelOf = (tag: ProviderTag) =>
		connections.get(tag)?.model ??
		first.get(tag) ??
		sources.find((source) => source.tag === tag)?.initial ??
		"";
	const modelName = (tag: ProviderTag, id = modelOf(tag)) => {
		const known = firstNames.get(id);
		if (known) return known;
		return offers.find((offer) => offer.id === id)?.name ?? id;
	};
	const describe = (route: InferenceRoute) =>
		`${inferenceName(route.tag)} · ${route.tag === "browser" ? "SmolLM2" : modelName(route.tag, route.model)}`;

	const editor = providerEditor(root, {
		changed(tag, model, harness, included) {
			if (!isProviderTag(tag)) return;
			const key = editor.keys[tag];
			const custom = editor.endpoints[tag];
			const offer =
				custom?.model ??
				offers.find((item) => item.tag === tag && item.id === model);
			if (key || (hasFree(tag) && model !== freeModels[tag]))
				connections.set(tag, {
					tag,
					model,
					key: key || undefined,
					free: offer ? costless(offer) : model === first.get(tag),
					harness,
					endpoint: custom?.url,
				});
			else connections.delete(tag);
			if (included) {
				off.delete(tag);
				primary = tag;
			} else {
				off.add(tag);
				if (primary === tag) primary = undefined;
			}
			apply();
		},
		estimate: (offer) =>
			costless(offer)
				? "Free, with a limit on how often you can ask."
				: `$${offer.input} in and $${offer.output} out per 1M tokens. Nod sends its instructions with each message.`,
		note: ({ tag }) =>
			tag === "kilo"
				? "Kilo’s free models may log your chats and train on them."
				: tag === "openrouter"
					? "Nemotron 3 Ultra works without a key, through Kilo, and may train on your chats. Sign in for your own limit and more models."
					: "Your key stays in this tab. Reload to clear it.",
		routed: true,
		base,
	});

	function draw() {
		const routes = plan();
		for (const [i, target] of inferenceTargets.entries()) {
			const node = guideElement<HTMLElement>(
				story,
				`[data-inference=${target}]`,
			);
			const place = routes.findIndex(({ tag }) => tag === target);
			const held = hold(target, { rule, off, primary, connections });
			const answered = place >= 0 && report.answered === target;
			const first = place === 0 && !report.answered;
			const route = routes[place] ?? { tag: target };
			const { model, harness } =
				"model" in route ? route : { model: undefined, harness: undefined };
			node.toggleAttribute("data-quoted", first);
			node.toggleAttribute("data-routed", answered);
			node.toggleAttribute(
				"data-excluded",
				held === "Off" || held === "Blocked",
			);
			guideElement(node, "[data-inference-model]").textContent =
				target === "browser"
					? "SmolLM2"
					: modelName(target, model) +
						(harness ? ` · ${harnesses[harness].name}` : "");
			guideElement(node, "[data-verdict]").textContent =
				held ??
				(answered
					? "Answered"
					: report.failed.includes(target)
						? "Busy"
						: place === 0
							? "Primary"
							: "Standby");
			const path = guideElement(story, `[data-inference-path="${i}"]`);
			path.toggleAttribute("data-quoted", first);
			path.toggleAttribute("data-traced", answered);
			if (first || answered) path.parentElement?.append(path);
		}
	}
	function apply() {
		report = { failed: [] };
		modelRoutes.set(plan());
		draw();
		changed();
	}
	async function refresh() {
		if (offersFresh(fetched)) return;
		const usable = () => offers.filter(({ withoutTools }) => !withoutTools);
		editor.setOffers(usable(), true);
		try {
			const client: Client = await import(
				/* @vite-ignore */ `${base}gateway.mjs`
			);
			offers = await client.loadOffers(
				fetch,
				sources.map(({ tag }) => tag),
			);
			const complete = sources.every(({ tag }) =>
				offers.some((offer) => offer.tag === tag),
			);
			fetched = complete ? Date.now() : 0;
		} catch {}
		editor.setOffers(usable(), false);
		draw();
	}
	modelReport.follow((next) => {
		report = next;
		draw();
	});

	function explain(choice: InferenceRule): [string, string] {
		const [first, ...rest] = plan(choice);
		if (!first) return ["No model is ready", "Turn on an inference target."];
		return [
			describe(first),
			choice === "private"
				? "Your chats stay on this device."
				: rest.length
					? `${rest.map(({ tag }) => inferenceName(tag)).join(" + ")} on standby.`
					: "No other target is on standby.",
		];
	}
	function routing(): RoutingRules {
		return {
			current: rule,
			rules: inferenceRules.map(({ id, title, detail }) => ({
				id,
				title,
				detail,
			})),
			cost: (id) =>
				plan(inferenceRule(id)).some(
					(route) => route.tag !== "browser" && route.key,
				)
					? "Your provider bills your key"
					: "Free only · 0¢",
			preview: (id) => explain(inferenceRule(id)),
			save(id) {
				rule = inferenceRule(id);
				apply();
			},
		};
	}
	function openBrowser() {
		const { get, secret } = dialog;
		include.checked = !off.has("browser");
		include.onchange = null;
		get("[data-include-label]").textContent = "Route to this target";
		for (const part of [".box-links", "[data-terms-row]", "[data-key-editor]"])
			get(part).hidden = true;
		secret.disabled = true;
		get("[data-box-warning]").textContent =
			"Downloads about 140 MB the first time it answers.";
		dialog.open(
			"box",
			inferenceName("browser"),
			"SmolLM2 answers in this tab when no other model can. Nothing leaves your device.",
			() => {
				if (include.checked) off.delete("browser");
				else off.add("browser");
				apply();
				return true;
			},
		);
	}
	function open(target: string) {
		if (target === "browser") return openBrowser();
		const source = sources.find(({ tag }) => tag === target);
		if (!source) return;
		void refresh();
		editor.open(source, modelOf(source.tag), {
			custom: true,
			harness: connections.get(source.tag)?.harness,
			included: !off.has(source.tag),
		});
	}

	return {
		routing,
		open,
		usesFree: () =>
			plan().some((route) => route.tag !== "browser" && !route.key),
		free: () =>
			openTerms.filter(({ tag }) =>
				planInference({ rule, off, connections: new Map() }).some(
					(route) =>
						route.tag !== "browser" && (route.tag === tag || tag === "kilo"),
				),
			),
		handoff(params: URLSearchParams, active: boolean) {
			saveInference(params, active ? { rule, off } : undefined);
		},
		saved() {
			const params = new URLSearchParams();
			saveInference(params, { rule, off });
			return params.toString();
		},
		restore(params: URLSearchParams) {
			const saved = savedInference(params);
			rule = saved.rule;
			for (const target of saved.off) off.add(target);
			modelRoutes.set(plan());
			draw();
		},
	};
}
