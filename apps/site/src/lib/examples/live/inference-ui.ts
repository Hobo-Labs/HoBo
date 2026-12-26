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
	type InferenceTarget,
	isProviderTag,
	type ModelConnection,
	noReport,
	type ProviderTag,
} from "../browser/nod/models.js";
import type { DestinationDialog } from "../destination.js";
import { targetExecution } from "../execution.js";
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
import { freeModel, type HostingModel } from "./hosting-costs.js";
import { joining } from "./pool-ui.js";

type Client = typeof import("./gateway/index.js");
const sources = [...freeProviders, ...providers];
const first = new Map<string, string>(Object.entries(firstModels));
const chats = (count: number) => `${count} ${count === 1 ? "chat" : "chats"}`;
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
	let rule: InferenceRule = "all";
	let offers: Offer[] = [...nativeModels];
	let fetched = 0;
	let report = noReport;

	const plan = (choice = rule) =>
		planInference({ rule: choice, off, connections });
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
			if (included) off.delete(tag);
			else off.add(tag);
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
			const route = routes.find(({ tag }) => tag === target);
			const held = hold(target, { rule, off, connections });
			const busy = report.busy.includes(target);
			const answered = !!route && report.answered === target;
			const ready = !!route && !busy;
			const answers = report.answers[target];
			const { model, harness } =
				route && "model" in route
					? route
					: { model: undefined, harness: undefined };
			node.toggleAttribute("data-quoted", ready);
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
				held ?? (busy ? "Busy" : answers ? chats(answers) : "Ready");
			const path = guideElement(story, `[data-inference-path="${i}"]`);
			path.toggleAttribute("data-quoted", ready);
			path.toggleAttribute("data-traced", answered);
			if (ready) path.parentElement?.append(path);
		}
	}
	function apply() {
		report = { ...noReport, answers: report.answers };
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
		const routes = plan(choice);
		if (!routes.length)
			return ["No model is ready", "Turn on an inference target."];
		const waiting = inferenceTargets.filter(
			(target) =>
				hold(target, { rule: choice, off, connections }) === "Add key",
		);
		return [
			`Routes to ${routes.map(({ tag }) => inferenceName(tag)).join(" + ")}`,
			choice === "private"
				? "Your chats stay on this device."
				: waiting.length
					? `${joining(waiting.map(inferenceName))} once you add a key.`
					: "Every target that this rule allows is ready.",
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
		include.disabled = false;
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
			"SmolLM2 answers its share of chats in this tab. To keep every chat here, edit HoBo AI’s rules.",
			targetExecution("browser", "available"),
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
		model: (): HostingModel => {
			const remote = plan().flatMap((route) =>
				route.tag === "browser" ? [] : [route],
			);
			if (!remote.length) return { kind: "local" };
			return remote.some(({ key }) => key) ? { kind: "metered" } : freeModel;
		},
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
