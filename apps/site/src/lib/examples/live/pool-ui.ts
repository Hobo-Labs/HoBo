import { readExecutionEvidence } from "@hobo/core/execution-evidence-schemas";
import type { DestinationDialog } from "../destination.js";
import { targetExecution } from "../execution.js";
import { guideElement } from "../guide-element.js";
import type { RoutingRules } from "../routing-rules.js";
import {
	type HostingInput,
	type HostingModel,
	hostingTerms,
	hostingView,
} from "./hosting-costs.js";
import { defaultNeeds, type HostingNeeds } from "./hosting-needs.js";
import { type ModelAnswer, modelChoice, noAnswer } from "./model-step.js";
import {
	isPlace,
	type Place,
	type PoolRule,
	placeLabel,
	places,
	planPool,
	poolRule,
	poolRules,
} from "./pool.js";
import { type App, PROVIDERS, type Provider } from "./types.js";

export const placeList = (items: readonly Place[]) =>
	items.map(placeLabel).join(" + ");

export const joining = (names: readonly string[]) =>
	names.length > 1
		? `${names.slice(0, -1).join(", ")} and ${names.at(-1)} join`
		: `${names[0]} joins`;

export type PlaceState = "Live" | "Starting" | "Stopped";

export function poolControls(
	root: HTMLElement,
	dialog: DestinationDialog,
	context: {
		story: () => HTMLElement;
		local: () => boolean;
		companion: () => boolean;
		state: (place: Place) => PlaceState | undefined;
	},
	changed: () => void,
) {
	const excluded = new Set<Place>();
	const keys = new Map<Provider, string>();
	const failed = new Set<Place>();
	let rule: PoolRule = "all";
	let needs = defaultNeeds;
	let owner = noAnswer;
	const include = guideElement<HTMLInputElement>(
		root,
		"[name=include-provider]",
	);

	const listed = (selector: string) =>
		Array.from(
			context.story().querySelectorAll<HTMLElement>(selector),
			(el) => el.dataset.target,
		).filter(isPlace);
	const pool = () => listed("[data-target]");
	const notReady = () => new Set(listed("[data-target][data-not-ready]"));
	const listedEvidence = (place: Place) =>
		readExecutionEvidence(
			JSON.parse(
				guideElement<HTMLElement>(context.story(), `[data-target=${place}]`)
					.dataset.evidence ?? "null",
			),
		);
	const plan = (choice: PoolRule = rule) =>
		planPool(pool(), choice, {
			notReady: notReady(),
			local: context.local(),
			companion: context.companion(),
			excluded,
			keys,
			failed,
		});
	const waiting = (skipped: ReadonlyMap<Place, string>) =>
		[...skipped].flatMap(([place, reason]) =>
			["Set up", "Add token"].includes(reason) ? [place] : [],
		);
	function explain(choice: PoolRule = rule): [string, string] {
		const { provision, skipped } = plan(choice);
		const later = waiting(skipped);
		const routed = provision.map(({ place }) => place);
		const held = notReady();
		const offered = pool().filter((place) => !held.has(place));
		return [
			routed.length ? `Routes to ${placeList(routed)}` : "No target is ready",
			choice === "private"
				? "Your app stays on this device."
				: later.length
					? `${joining(later.map(placeLabel))} once set up. Select a target to configure it.`
					: !offered.length
						? "HoBo can’t deploy this app yet."
						: !routed.length
							? "Select a target to turn it on."
							: held.size
								? `${placeList([...held])} can’t run this app yet.`
								: "Every target in this pool is ready.",
		];
	}

	function update() {
		const { provision, skipped } = plan();
		const story = context.story();
		const [title, detail] = explain();
		guideElement(story, "[data-route-plan]").textContent = title;
		guideElement(story, "[data-route-next]").textContent = detail;
		for (const [i, place] of pool().entries()) {
			const target = guideElement(story, `[data-target=${place}]`);
			const role = provision.find((item) => item.place === place)?.role;
			const state = context.state(place);
			const reason = skipped.get(place);
			target.toggleAttribute("data-quoted", !!role && !state);
			target.toggleAttribute("data-stopped", state === "Stopped");
			target.toggleAttribute(
				"data-excluded",
				reason === "Off" ||
					reason === "Not ready" ||
					reason === "Blocked" ||
					reason === "Unsupported",
			);
			guideElement(target, "[data-verdict]").textContent = state
				? state
				: role
					? rule === "standby"
						? role === "primary"
							? "Primary"
							: "Standby"
						: "Ready"
					: (reason ?? "");
			for (const path of story.querySelectorAll(`[data-path="${i}"]`))
				path.toggleAttribute("data-quoted", !!role);
		}
		return provision;
	}

	function resources() {
		const { services = "", stores = "" } = context.story().dataset;
		const list = (names: string, service: boolean) =>
			names
				.split(" ")
				.filter(Boolean)
				.map((name) => ({ name, service }));
		return [...list(services, true), ...list(stores, false)];
	}

	function hosting(
		app: App,
		model: HostingModel | undefined,
		choice: PoolRule = rule,
		wanted: HostingNeeds = needs,
		answer: ModelAnswer = owner,
	): HostingInput {
		return {
			app,
			resources: resources(),
			places: pool().filter(
				(place) =>
					!excluded.has(place) &&
					!notReady().has(place) &&
					(place === "browser" || choice !== "private"),
			),
			local: context.local(),
			model,
			ownerModel: app === "nod" ? answer.choice : undefined,
			connected: [
				...keys.keys(),
				...(context.companion() ? (["cloudflare"] as const) : []),
			],
			needs: wanted,
			now: Date.now(),
		};
	}

	function routing(app: App, model: HostingModel | undefined): RoutingRules {
		return {
			current: rule,
			rules: poolRules.map(({ id, title, detail }) => ({ id, title, detail })),
			preview: (id) => explain(poolRule(id).id),
			hosting: {
				needs,
				...(app === "nod" && {
					model: {
						answer: owner,
						pageModel: model,
						runsHere: context.local(),
					},
				}),
				view: (id, wanted, answer) =>
					hostingView(hosting(app, model, poolRule(id).id, wanted, answer)),
			},
			save(id, _cents, wanted = needs, answer = owner) {
				rule = poolRule(id).id;
				needs = wanted;
				owner = answer;
			},
		};
	}

	function open(id: string) {
		if (!isPlace(id)) return;
		const { get, secret } = dialog;
		const provider = id === "browser" ? undefined : id;
		const info = provider ? PROVIDERS[provider] : undefined;
		const setup = provider === "cloudflare" && !context.companion();
		const held = notReady().has(id);
		const listed = listedEvidence(id);
		include.checked = !held && !excluded.has(id);
		include.disabled = held;
		include.onchange = null;
		get("[data-include-label]").textContent = "Route to this target";
		get(".box-links").hidden = !info;
		get("[data-key-link]").hidden = held || !info?.tokens;
		if (info?.tokens) get("[data-key-link]").setAttribute("href", info.tokens);
		get("[data-key-link]").textContent = "Create a token";
		if (info) get("[data-rates]").setAttribute("href", info.pricing);
		get("[data-terms-row]").hidden = held || !info;
		if (info) {
			get("[data-terms-name]").textContent = `${info.label}’s`;
			get("[data-terms-link]").setAttribute("href", info.terms);
			get("[data-privacy-link]").setAttribute("href", info.privacy);
		}
		get("[data-key-editor]").hidden = held || !info?.tokens;
		get("[data-key-label]").textContent = info?.anonymous
			? "Access token (optional)"
			: "Access token";
		get("[data-key-help]").textContent = info
			? `Stays in this tab until you reload. Only ${info.label} receives it.`
			: "";
		secret.disabled = false;
		secret.placeholder = "";
		secret.value = (provider && keys.get(provider)) ?? "";
		secret.oninput = () => secret.setCustomValidity("");
		get("[data-box-warning]").textContent = held
			? "HoBo won’t deploy this app here until its listing says this target is ready."
			: setup
				? "Cloudflare only accepts requests from a server. HoBo’s desktop companion handles that for you."
				: info?.anonymous
					? info.tokens
						? "No account needed. Add a token to deploy to your own account instead."
						: "No account needed. Claim your copy after it’s live to keep it."
					: info
						? "Deploys a new project to your account. Delete it there when you finish."
						: context.local()
							? "Nothing leaves your device."
							: "This browser can’t run this app. HoBo routes it to your other targets.";
		dialog.open(
			"box",
			placeLabel(id),
			info
				? `Public copies on ${info.label}, checked before HoBo shares the link.`
				: "Runs the app in this tab. No account needed.",
			targetExecution(
				id,
				held
					? listed.availability
					: setup || (!provider && !context.local())
						? "unsupported"
						: !provider || info?.anonymous || keys.has(provider)
							? "available"
							: "credential-required",
				listed.mode === "live" && listed.run ? { [id]: listed.run } : {},
			),
			() => {
				const key = secret.value.trim();
				if (key && !/^[!-~]{1,4096}$/u.test(key)) {
					secret.setCustomValidity("Enter a token without spaces.");
					secret.reportValidity();
					return false;
				}
				if (held) return true;
				if (include.checked) excluded.delete(id);
				else excluded.add(id);
				failed.delete(id);
				if (provider) {
					if (key) keys.set(provider, key);
					else keys.delete(provider);
				}
				changed();
				return true;
			},
		);
		get("[data-setup-slot]").hidden = held || !setup;
	}

	return {
		plan,
		update,
		explain,
		routing,
		terms: (app: App, model: HostingModel | undefined) =>
			rule + hostingTerms(hosting(app, model)),
		open,
		key: (provider: Provider) => keys.get(provider),
		fail: (place: Place) => failed.add(place),
		retry: () => failed.clear(),
		blocked: (place: Place) => rule === "private" && place !== "browser",
		handoff(params: URLSearchParams, active: boolean) {
			for (const name of ["rule", "off", "nod-model"]) params.delete(name);
			if (!active) return;
			if (rule !== "all") params.set("rule", rule);
			if (excluded.size) params.set("off", [...excluded].join(","));
			if (owner.choice) params.set("nod-model", owner.choice);
		},
		restore(params: URLSearchParams) {
			rule = poolRule(params.get("rule")).id;
			owner = { ...noAnswer, choice: modelChoice(params.get("nod-model")) };
			const off = params.get("off")?.split(",") ?? [];
			for (const place of places) if (off.includes(place)) excluded.add(place);
		},
	};
}
