import {
	COST_SOURCE,
	modelId,
	nativeModels,
	type Offer,
	offersFresh,
	providers,
	type RequestPolicy,
} from "@hobo/ai/catalog";
import type { Plan } from "@hobo/ai/policy";
import { guideElement } from "../../guide-element.js";
import type { RoutingRules } from "../../routing-rules.js";
import { post } from "../client.js";
import { remembered, savedAccess } from "../connection/providers.js";
import { budgeted, dailyLimit } from "../spending.js";
import { providerEditor } from "./editor.js";
import { taskSummary } from "./task-summary.js";

type Client = typeof import("@hobo/ai");
type Result = Awaited<ReturnType<Client["runGateway"]>>;
const money = (value: number) =>
	value === 0 ? "Free" : Number(value.toPrecision(4)) + "¢";
const centsLabel = (value: number) => (value === 0 ? "0¢" : money(value));
const press = (element: HTMLElement, chosen: boolean) =>
	element.setAttribute("aria-pressed", String(chosen));
export function gatewayControls(
	root: HTMLElement,
	output: HTMLElement,
	base: string,
) {
	const story = guideElement<HTMLElement>(root, "[data-story=gateway]");
	const get = (s: string) => guideElement<HTMLElement>(story, s);
	const runtime = guideElement<HTMLDialogElement>(
		story,
		"[data-runtime] dialog",
	);
	guideElement<HTMLElement>(root, "[data-settings-open]").onclick = () => {
		runtime.showModal();
		guideElement(runtime, ".policy-body").scrollTop = 0;
	};
	for (const close of runtime.querySelectorAll<HTMLButtonElement>(
		"[data-settings-close]",
	))
		close.onclick = () => runtime.close();
	const limit = guideElement<HTMLInputElement>(story, "[name=model-cost]");
	const prompt = guideElement(story, "textarea");
	const presets = story.querySelectorAll<HTMLButtonElement>("[data-price]");
	const rules = story.querySelectorAll<HTMLButtonElement>(
		"[data-gateway-rule]",
	);
	const demo = guideElement<HTMLButtonElement>(story, "[data-budget-demo]");
	const client = (): Promise<Client> =>
		import(/* @vite-ignore */ base + "gateway.mjs");
	const selected: Record<string, string> = {};
	const preferred = (tag: string) =>
		providers.find((p) => p.tag === tag) ?? providers[0];
	const hosted = () =>
		!!story.querySelector("[data-host=cloudflare][aria-pressed=true]");
	let primary: string = providers[0].tag;
	let policy = "quality";
	let result: (Result & { limit: number }) | undefined;
	let offers: Offer[] = nativeModels;
	let planner: Client["planQuestion"] | undefined;
	let pending: Promise<void> | undefined;
	let fetched = 0;
	const editor = providerEditor(root, {
		changed(tag, id) {
			selected[tag] = id;
			primary = tag;
			change();
		},
		estimate(model) {
			if (!planner) return "Checking prices…";
			try {
				const quote = planner(
					{
						prompt: prompt.value,
						preference: "quality",
						cents: dailyLimit(limit.valueAsNumber),
						policy: { routes: [{ tag: model.tag, id: model.id }] },
					},
					[model],
				).prices[0];
				if (!quote) return "Price unavailable.";
				return (
					"This question · " +
					money(quote.maxCents) +
					" · " +
					(quote.withinBudget ? "Within" : "Over") +
					" your " +
					dailyLimit(limit.valueAsNumber) +
					"¢ limit"
				);
			} catch {
				return "Check the question and budget for an estimate.";
			}
		},
		note: () =>
			"You can preview prices without a key. Keys clear after each run.",
		remembers: (tag) => !hosted() && remembered(root, tag),
	});
	const { keys, endpoints } = editor;
	function change() {
		limit.dispatchEvent(new Event("input", { bubbles: true }));
	}
	for (const preset of presets)
		preset.onclick = () => {
			limit.value = preset.dataset.price ?? "";
			change();
		};
	for (const rule of rules)
		rule.onclick = () => {
			policy = rule.dataset.gatewayRule ?? "quality";
			change();
		};
	const sonnet = "anthropic/claude-sonnet-5.5";
	const mini = "openai/gpt-4.1-mini";
	const livePair = () =>
		offers.some((m) => m.tag === "vercel" && m.id === sonnet) &&
		offers.some((m) => m.tag === "openrouter" && m.id === mini);
	const selectedPair = () =>
		primary === "vercel" &&
		selected.vercel === sonnet &&
		selected.openrouter === mini;
	const comparingSonnet = () =>
		(selectedPair() ||
			(primary === "anthropic" &&
				selected.anthropic === "claude-sonnet-5-5" &&
				selected.openai === "gpt-4.1-mini")) &&
		policy === "quality" &&
		limit.valueAsNumber === 0.05;
	demo.onclick = () => {
		if (pending || connected() || Object.keys(endpoints).length) return;
		const raise = comparingSonnet();
		primary = livePair() ? "vercel" : "anthropic";
		if (primary === "vercel") {
			selected.vercel = sonnet;
			selected.openrouter = mini;
		}
		selected.anthropic = "claude-sonnet-5-5";
		selected.openai = "gpt-4.1-mini";
		policy = "quality";
		limit.value = raise ? "0.2" : "0.05";
		change();
	};
	for (const sample of story.querySelectorAll<HTMLButtonElement>(
		"[data-task-sample]",
	)) {
		sample.onclick = () => {
			if (connected() || Object.keys(endpoints).length) return;
			const task = sample.dataset.taskSample;
			prompt.value =
				task === "proof"
					? "Prove linearizability of the distributed consensus protocol."
					: task === "code"
						? "Implement a TypeScript function that sorts dates."
						: "What is Japan’s capital?";
			selected.anthropic = "claude-sonnet-5-5";
			selected.openai = "gpt-4.1-nano";
			selected.openrouter = mini;
			selected.vercel = sonnet;
			primary = "openrouter";
			policy = "auto";
			limit.value = task === "proof" ? "3" : "0.2";
			change();
		};
	}
	const stored = (tag: string) =>
		!hosted() && !Object.keys(endpoints).length && remembered(root, tag);
	const hasKey = (tag: string) => Boolean(keys[tag]) || stored(tag);
	const connected = () => providers.some((p) => hasKey(p.tag));
	const available = () => [
		...offers.filter((m) => !endpoints[m.tag]),
		...Object.values(endpoints).map((item) => item.model),
	];
	function open(
		tag = story.querySelector<HTMLElement>("[data-provider][data-quoted]")
			?.dataset.provider ?? primary,
	) {
		const provider = preferred(tag);
		if (!pending && !offers.some((m) => m.tag === provider.tag)) void refresh();
		editor.open(provider, selected[provider.tag] ?? provider.initial, {
			custom: !hosted(),
		});
	}
	for (const provider of providers) {
		selected[provider.tag] = provider.initial;
		get("[data-provider=" + provider.tag + "]").onclick = () =>
			open(provider.tag);
	}
	function settings(
		rule = policy,
		cents = dailyLimit(limit.valueAsNumber),
	): RequestPolicy {
		if (rule === "auto" && Object.keys(endpoints).length)
			throw Error("Choose official endpoints for task benchmarks.");
		const routes = [
			preferred(primary),
			...providers
				.filter((p) => p.tag !== primary)
				.sort((a, b) =>
					selectedPair()
						? Number(b.tag === "openrouter") - Number(a.tag === "openrouter")
						: 0,
				),
		]
			.filter((p) => rule !== "only" || p.tag === primary)
			.filter((p) => !connected() || hasKey(p.tag))
			.map((p) => ({ tag: p.tag, id: selected[p.tag] ?? p.initial }));
		if (!routes.length)
			throw new Error(
				"Add a key for " +
					preferred(primary).name +
					" or change your routing rule.",
			);
		return {
			prompt: prompt.value,
			preference: rule === "economy" || rule === "auto" ? rule : "quality",
			cents,
			policy: { routes },
		};
	}
	function handoff(url: URL, active: boolean) {
		const params = url.searchParams;
		for (const name of [
			"primary",
			"limit",
			"prefer",
			...providers.map((p) => p.tag),
		])
			params.delete(name);
		if (!active) return;
		params.set("limit", limit.value);
		params.set("primary", primary);
		params.set("prefer", policy);
		for (const p of providers) params.set(p.tag, selected[p.tag] ?? p.initial);
	}
	function restore(params: URLSearchParams) {
		primary = preferred(params.get("primary") ?? "").tag;
		const prefer = params.get("prefer");
		if (prefer === "only" || prefer === "economy" || prefer === "auto")
			policy = prefer;
		if (params.has("limit")) limit.value = params.get("limit") ?? "";
		for (const p of providers) {
			const id = params.get(p.tag);
			if (id && modelId.test(id)) selected[p.tag] = id;
		}
	}
	function routing(): RoutingRules {
		return {
			current: policy,
			rules: [
				{
					id: "quality",
					title: "Prefer my selection",
					detail: "Switch if unavailable or over budget.",
				},
				{
					id: "auto",
					title: "Auto by task",
					detail:
						"Compare cost per success using task difficulty and benchmarks.",
				},
				{
					id: "economy",
					title: "Lowest price",
					detail: "Compare the models you connected.",
				},
				{
					id: "only",
					title: "No fallback",
					detail: "Stop if the selected model cannot run.",
				},
			],
			budget: {
				unit: "question",
				amounts: [0, 0.05, 0.2, 0.5],
				cents: limit.valueAsNumber,
				note: "Estimate for a short reply. Actual charges may vary.",
			},
			preview(rule, cents) {
				if (!planner) return ["Checking prices…", "Your question stays here."];
				const { chosen, reason } = planner(settings(rule, cents), available());
				return [
					chosen
						? chosen.provider +
							" · " +
							chosen.name +
							" · " +
							money(chosen.maxCents)
						: "No eligible model",
					reason,
				];
			},
			save(rule, cents) {
				policy = rule;
				limit.valueAsNumber = cents;
			},
		};
	}
	function render(plan?: Plan, error?: string) {
		const winner = result?.tag ?? plan?.chosen?.tag;
		const catalog = available();
		demo.disabled = !!pending;
		demo.textContent = comparingSonnet()
			? "Compare with a 0.2¢ limit"
			: livePair()
				? "Try live prices at 0.05¢"
				: "Try published rates at 0.05¢";
		const preview = !connected() && !Object.keys(endpoints).length && !result;
		demo.hidden = !preview || policy === "auto";
		get("[data-task-examples]").hidden = !preview || policy !== "auto";
		taskSummary(get("[data-task-summary]"), plan, result);
		for (const rule of rules) press(rule, rule.dataset.gatewayRule === policy);
		for (const [i, provider] of providers.entries()) {
			const { tag } = provider;
			const button = get("[data-provider=" + tag + "]");
			const id = selected[tag] ?? provider.initial;
			const offer = catalog.find((m) => m.id === id && m.tag === tag);
			const quote = plan?.prices.find((p) => p.tag === tag);
			const pick = winner === tag;
			const rank = plan?.routes.findIndex((route) => route.tag === tag) ?? -1;
			const active =
				policy !== "economy" && policy !== "auto" && primary === tag;
			press(button, active);
			button.dataset.modelId = id;
			button.toggleAttribute("data-quoted", pick && !result);
			button.toggleAttribute("data-routed", pick && !!result);
			const path = get('[data-path="' + i + '"]');
			path.toggleAttribute("data-quoted", pick && !result);
			path.toggleAttribute("data-traced", pick && !!result);
			if (pick) path.parentElement?.append(path);
			const label = offer?.name ?? (pending ? "Checking…" : "Choose model");
			guideElement(button, "[data-vendor]").textContent = label;
			button.title = provider.name + " · " + id;
			guideElement(button, "[data-provider-name]").textContent = endpoints[tag]
				? provider.name + " API"
				: provider.name;
			guideElement(button, "[data-price-label]").textContent =
				pick && result
					? money(result.costCents)
					: quote
						? money(quote.maxCents)
						: "—";
			guideElement(button, "[data-model-status]").textContent = pick
				? result
					? "Answered"
					: connected()
						? "Selected"
						: "Preview"
				: !offer
					? pending
						? "Loading"
						: "Unavailable"
					: hasKey(tag) && !quote
						? "Excluded"
						: connected() && !hasKey(tag)
							? "Add key"
							: !quote
								? "Off"
								: plan?.task && !quote.estimate
									? "No data"
									: plan?.task && !quote.estimate?.qualified
										? "Below target"
										: !quote.withinBudget
											? "Over limit"
											: rank > 0 && !result
												? "Backup " + rank
												: "Ready";
		}
		const chosen = plan?.chosen;
		const source = guideElement<HTMLAnchorElement>(story, "[data-rate-source]");
		const rates = get("[data-token-rates]");
		const offer =
			!result &&
			(chosen ??
				(plan?.task ? undefined : plan?.prices.find((p) => p.tag === primary)));
		source.textContent = "";
		source.removeAttribute("href");
		rates.textContent = "";
		if (offer) {
			const { tag, input, output } = offer;
			const provider = preferred(tag);
			if (endpoints[tag]) source.textContent = "Custom rates";
			else if (tag === "openai" || tag === "anthropic") {
				const published = COST_SOURCE[tag];
				source.href = published.sourceUrl;
				source.textContent =
					provider.name + " rates · " + published.transcribedOn;
			} else {
				source.href = provider.endpoint.replace("/chat/completions", "/models");
				source.textContent =
					provider.name +
					" catalog · " +
					new Date(fetched).toLocaleTimeString();
			}
			rates.textContent =
				" · $" + input + " input / $" + output + " output per 1M tokens";
		}
		const impact = get("[data-model-impact]");
		const cap = dailyLimit(limit.valueAsNumber);
		const first = plan?.prices.find((route) => route.tag === primary);
		impact.textContent = "";
		if (result) {
			impact.textContent =
				"Limit " +
				centsLabel(result.limit) +
				" · Route estimate " +
				centsLabel(result.maxCents) +
				" · " +
				(result.estimated ? "Usage estimate " : "Billed ") +
				centsLabel(result.costCents);
		} else if (plan) {
			const label = cap < limit.valueAsNumber ? "Daily budget left " : "Limit ";
			const difference = first && chosen ? first.maxCents - chosen.maxCents : 0;
			const comparison =
				!plan.task && first && difference > 0
					? money(difference) + " less than " + first.name + " (estimate)"
					: chosen
						? centsLabel(Math.max(0, cap - chosen.maxCents)) +
							" below the limit"
						: "No question sent";
			impact.textContent = label + centsLabel(cap) + " · " + comparison;
		}
		const title = get("[data-model-winner]");
		title.textContent = result
			? result.provider + " answered · " + result.name
			: chosen
				? chosen.provider +
					" · " +
					chosen.name +
					" · " +
					money(chosen.maxCents) +
					(chosen.maxCents ? " estimated" : "")
				: plan || error
					? "No route selected"
					: "Checking prices…";
		title.title = title.textContent;
		get("[data-model-why]").textContent =
			result?.reason ??
			error ??
			plan?.reason ??
			"Your question stays here until you ask.";
	}
	function draw() {
		try {
			render(planner?.(settings(), available()));
		} catch (error) {
			render(
				undefined,
				error instanceof Error ? error.message : "Check your routes.",
			);
		}
	}
	async function refresh() {
		if (pending) return pending;
		pending = (async () => {
			const gateway = await client();
			planner = gateway.planQuestion;
			draw();
			offers = await gateway.loadOffers();
			fetched = Date.now();
		})();
		try {
			await pending;
		} catch {
			planner = undefined;
		} finally {
			pending = undefined;
			editor.setOffers(offers, false);
			if (planner) draw();
			else render(undefined, "Couldn’t load the gateway. Reload to retry.");
			story.dispatchEvent(new Event("pricesready", { bubbles: true }));
		}
	}
	function update() {
		if (hosted())
			for (const p of providers)
				if (endpoints[p.tag]) {
					delete endpoints[p.tag];
					selected[p.tag] = p.initial;
				}
		for (const preset of presets)
			press(preset, Number(preset.dataset.price) === limit.valueAsNumber);
		if (!pending && !offersFresh(fetched)) {
			editor.setOffers(offers, true);
			void refresh();
		}
		draw();
	}
	async function ask(id: string, direct: boolean) {
		const input = settings();
		const allowed: Record<string, string> = {};
		const saved: string[] = [];
		for (const { tag } of input.policy?.routes ?? [])
			if (keys[tag]) allowed[tag] = keys[tag];
			else if (stored(tag)) saved.push(tag);
		const payload = { ...input, keys: allowed };
		const response = await budgeted(
			input.cents,
			async () =>
				direct || (!id && Object.keys(endpoints).length)
					? await (await client()).runGateway(payload, fetch, endpoints)
					: await post<Result>("run", {
							id,
							kind: "gateway",
							input: payload,
							...savedAccess(root, saved),
						}),
			(reply) => reply.costCents,
		);
		result = { ...response, limit: input.cents };
		output.textContent = result.answer;
		if (result.tokens) {
			const usage = document.createElement("p");
			usage.textContent =
				"Tokens · " +
				result.tokens.input +
				" in · " +
				result.tokens.output +
				" out";
			output.append(usage);
		}
		if (result.attempts.length > 1) {
			const receipt = document.createElement("p");
			receipt.textContent = result.attempts
				.map(
					(a) =>
						a.provider +
						" · " +
						a.model +
						(a.status === 200 ? " answered" : " declined"),
				)
				.join(" → ");
			output.append(receipt);
		}
		return [
			"Answer received",
			result.provider +
				" · " +
				result.resolvedModel +
				" · " +
				(result.costCents === 0
					? "Free"
					: money(result.costCents) +
						(result.estimated ? " estimated from usage" : " billed")),
		];
	}
	return {
		update,
		ask,
		open,
		connected,
		clear: editor.clear,
		routing,
		handoff,
		restore,
		reset: () => {
			result = undefined;
		},
	};
}
