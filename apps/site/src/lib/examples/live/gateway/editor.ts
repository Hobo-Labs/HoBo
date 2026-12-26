import { freeModels, hasFree } from "../../browser/nod/model-plan.js";
import {
	type HarnessId,
	harnessesFor,
	isHarnessId,
	isProviderTag,
} from "../../browser/nod/models.js";
import { providerExecution } from "../../execution.js";
import { showExecution } from "../../execution-note.js";
import { guideElement } from "../../guide-element.js";
import {
	customEndpoint,
	type Endpoints,
	modelId,
	type Offer,
	type Provider,
} from "./catalog.js";
import { signIn } from "./sign-in.js";

type EditorOptions = {
	changed: (
		tag: string,
		id: string,
		harness: HarnessId | undefined,
		included: boolean,
	) => void;
	estimate: (model: Offer) => string;
	note: (source: Provider) => string;
	remembers?: (tag: string) => boolean;
	routed?: boolean;
	base?: string;
};
type OpenOptions = {
	custom: boolean;
	harness?: HarnessId;
	included?: boolean;
};

export function providerEditor(
	root: HTMLElement,
	{
		changed,
		estimate,
		note: keyNote,
		remembers,
		routed,
		base = "",
	}: EditorOptions,
) {
	const panel = guideElement<HTMLDialogElement>(root, "[data-policy]");
	const get = (s: string) => guideElement(panel, s);
	const field = (s: string) => guideElement<HTMLInputElement>(panel, s);
	const secret = field("#provider-secret");
	const endpoint = field("[data-api-url]");
	const identifier = field("[data-custom-model]");
	const input = field("[data-custom-in]");
	const output = field("[data-custom-out]");
	const local = field("[data-loopback] input");
	const search = field("[data-find-model]");
	const list = get("[data-model-options]");
	const edit = get("[data-edit-endpoint]");
	const note = get("[data-catalog-note]");
	const message = get("[data-model-error]");
	const save = guideElement<HTMLButtonElement>(panel, "[data-done]");
	const include = field("[name=route-here]");
	const runWith = get("[data-run-with]");
	const runners = runWith.querySelectorAll<HTMLButtonElement>("[data-harness]");
	const account = guideElement<HTMLButtonElement>(panel, "[data-sign-in]");
	const keys: Record<string, string> = {};
	const endpoints: Endpoints = {};
	let source: Provider;
	let custom = false;
	let selected = "";
	let catalog: Offer[] = [];
	let loading = true;
	let harness: HarnessId | undefined;
	let waiting: AbortController | undefined;
	const keyless = () => !!routed && hasFree(source.tag);
	const standard = () =>
		!!routed && hasFree(source.tag) && selected === freeModels[source.tag];
	const open = () => source.tag === "kilo" || standard();
	const routes = () => !routed || include.checked;
	const loopback = () =>
		custom &&
		["localhost", "127.0.0.1", "[::1]"].includes(
			URL.parse(endpoint.value)?.hostname ?? "",
		);
	const saved = () =>
		!custom &&
		Object.keys(endpoints).every((tag) => tag === source.tag) &&
		!!remembers?.(source.tag);
	const showStatus = () =>
		showExecution(
			panel,
			providerExecution(source.tag, {
				local: loopback(),
				ready:
					!!secret.value.trim() ||
					(!custom && (saved() || (open() && !harness))),
			}),
		);
	const shown = () => panel.open && save.onclick === apply;
	function pickRunner(next?: HarnessId) {
		const offered: readonly string[] =
			routed && !custom && isProviderTag(source.tag)
				? harnessesFor[source.tag]
				: [];
		harness = next && offered.includes(next) ? next : undefined;
		runWith.hidden = !offered.length;
		for (const button of runners) {
			const id = button.dataset.harness ?? "";
			button.hidden = !!id && !offered.includes(id);
			button.setAttribute("aria-pressed", String(id === (harness ?? "")));
		}
	}
	function render() {
		if (!shown() || custom) return;
		const choices = catalog.filter((m) => m.tag === source.tag);
		const query = search.value.trim().toLowerCase();
		list.replaceChildren();
		const items = choices.filter((m) =>
			(m.name + " " + m.id).toLowerCase().includes(query),
		);
		for (const model of items) {
			const label = document.createElement("label");
			label.title = model.id;
			const radio = document.createElement("input");
			radio.type = "radio";
			radio.name = "gateway-model";
			radio.value = model.id;
			radio.checked = model.id === selected;
			radio.onchange = () => {
				selected = model.id;
				save.disabled = false;
				message.textContent = "";
				note.textContent = estimate(model);
				showStatus();
			};
			const title = document.createElement("span");
			const heading = document.createElement("strong");
			heading.textContent = model.name;
			const detail = document.createElement("small");
			detail.textContent = model.id;
			title.append(heading, detail);
			label.append(radio, title);
			for (const value of [model.input, model.output]) {
				const rate = document.createElement("span");
				rate.textContent = "$" + value;
				label.append(rate);
			}
			list.append(label);
		}
		save.disabled =
			routes() && !standard() && !items.some((m) => m.id === selected);
		if (!items.length)
			list.textContent = choices.length
				? "No matches. Try a different name."
				: loading
					? "Checking available models…"
					: "Catalog unavailable. Reopen to retry.";
		const choice = items.find((m) => m.id === selected);
		note.textContent = choice
			? estimate(choice)
			: "Select a model to see its cost for this question.";
	}
	function syncEndpoint() {
		const own = endpoints[source.tag];
		const active = custom ? (own?.url ?? source.endpoint) : source.endpoint;
		endpoint.value = active;
		identifier.value = custom ? (own?.model.id ?? "") : "";
		input.value = custom ? (own?.model.input ?? "") : "";
		output.value = custom ? (own?.model.output ?? "") : "";
		secret.value = "";
		secret.placeholder = saved() ? "Using saved key · optional override" : "";
		local.checked = false;
		get("[data-catalog]").hidden = custom;
		get("[data-custom-api]").hidden = !custom;
		get("[data-get-key]").hidden = custom;
		edit.textContent = custom ? "Use official API" : "Edit endpoint";
		get("[data-address]").textContent = custom
			? "Custom endpoint"
			: new URL(source.endpoint).hostname;
		get("[data-address]").title = custom ? "" : source.endpoint;
		get("[data-key-note]").textContent = custom
			? "Use a key issued by this server only."
			: keyNote(source);
		const kilo = source.tag === "kilo";
		get("[data-key-label]").textContent = kilo
			? "No key needed"
			: keyless()
				? "API key (optional)"
				: "API key";
		get("[data-get-key]").textContent = kilo ? "Terms" : "Get a key";
		secret.hidden = kilo;
		account.hidden = !routed || source.tag !== "openrouter";
		message.textContent = "";
		save.disabled = false;
		pickRunner(harness);
		updateLocal();
		render();
	}
	function updateLocal() {
		get("[data-loopback]").hidden = !loopback();
		local.checked = false;
		secret.disabled = false;
		showStatus();
	}
	function bind() {
		secret.oninput = () => {
			message.textContent = "";
			showStatus();
		};
		endpoint.oninput = () => {
			secret.value = "";
			updateLocal();
		};
		local.onchange = () => {
			secret.disabled = local.checked;
			secret.value = "";
			showStatus();
		};
		edit.onclick = () => {
			custom = !custom;
			if (!custom && endpoints[source.tag]) selected = source.initial;
			syncEndpoint();
		};
		search.oninput = () => {
			render();
			list.scrollTop = 0;
		};
		for (const button of runners)
			button.onclick = () => {
				const id = button.dataset.harness ?? "";
				pickRunner(isHarnessId(id) ? id : undefined);
				showStatus();
			};
		account.onclick = () => void connect();
		include.onchange = render;
		save.onclick = apply;
	}
	for (const close of panel.querySelectorAll<HTMLButtonElement>(
		"[data-dismiss]",
	))
		close.onclick = () => panel.close();
	async function connect() {
		waiting?.abort();
		const attempt = new AbortController();
		waiting = attempt;
		message.textContent = "";
		get("[data-key-note]").textContent =
			"Approve access in the new tab, then come back here.";
		try {
			const key = await signIn(base, attempt.signal);
			if (attempt.signal.aborted) return;
			secret.value = key;
			showStatus();
			get("[data-key-note]").textContent =
				"Signed in. Your key stays in this tab. Reload to clear it.";
		} catch (error) {
			if (attempt.signal.aborted) return;
			get("[data-key-note]").textContent = keyNote(source);
			message.textContent =
				error instanceof Error ? error.message : "Sign-in stopped. Try again.";
		}
	}
	panel.onclose = () => {
		waiting?.abort();
		secret.value = "";
	};
	function apply() {
		try {
			const tag = source.tag;
			const key = custom && local.checked ? "local" : secret.value.trim();
			const included = routes();
			if (routed && included && !key && (!open() || harness))
				throw new Error(
					hasFree(tag)
						? harness
							? "Sign in or add a key to run with this harness."
							: "Sign in or add a key to use this model."
						: "Add an API key to use this model.",
				);
			if (routed && key && !/^[!-~]+$/u.test(key))
				throw new Error("Check your API key.");
			if (custom) {
				const url = customEndpoint(tag, endpoint.value);
				if (url === source.endpoint)
					throw new Error("Choose the official API to see its models.");
				const id = identifier.value.trim();
				if (!modelId.test(id)) throw new Error("Enter a valid model ID.");
				if (
					[input, output].some((f) => !/^\d{1,5}(?:\.\d{1,6})?$/u.test(f.value))
				)
					throw new Error("Enter both rates. Use 0 for free models.");
				endpoints[tag] = {
					url,
					model: {
						id,
						name: id,
						tag,
						provider: new URL(url).hostname + " (" + source.name + " API)",
						input: input.value,
						output: output.value,
					},
				};
				selected = id;
			} else delete endpoints[tag];
			keys[tag] = key;
			secret.value = "";
			panel.close();
			changed(tag, selected, harness, included);
		} catch (error) {
			message.textContent =
				error instanceof Error ? error.message : "Check your settings.";
		}
	}
	function show(provider: Provider, id: string, options: OpenOptions) {
		bind();
		source = provider;
		harness = options.harness;
		get("[data-route-here]").hidden = !routed;
		include.checked = options.included ?? true;
		selected = id;
		custom = !!endpoints[source.tag];
		search.value = "";
		search.hidden = source.tag === "anthropic" || source.tag === "openai";
		get("h2").textContent =
			source.tag === "vercel" ? "Vercel AI Gateway" : source.name;
		guideElement<HTMLAnchorElement>(panel, "[data-get-key]").href = source.keys;
		edit.hidden =
			!options.custom ||
			!(source.tag === "openai" || source.tag === "anthropic");
		syncEndpoint();
		secret.value = keys[source.tag] ?? "";
		if (custom && secret.value === "local" && !get("[data-loopback]").hidden) {
			secret.value = "";
			secret.disabled = local.checked = true;
		}
		showStatus();
		panel.showModal();
		render();
		get(".policy-body").scrollTop = 0;
		list.scrollTop = Math.max(
			0,
			(list.querySelector("input:checked")?.closest("label")?.offsetTop ?? 0) -
				list.clientHeight / 2,
		);
	}
	return {
		open: show,
		keys,
		endpoints,
		setOffers: (items: Offer[], pending: boolean) => {
			const wasReady = catalog.length > 0;
			catalog = items;
			loading = pending;
			if (shown() && wasReady && search.hidden) {
				const choice = catalog.find(
					(m) => m.id === selected && m.tag === source.tag,
				);
				if (choice) note.textContent = estimate(choice);
				return;
			}
			render();
		},
		clear: () => {
			for (const name of Object.keys(keys)) delete keys[name];
			secret.value = "";
		},
	};
}
