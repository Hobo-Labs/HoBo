import { availableExamples } from "./browser/available.js";
import { runLinux } from "./browser/linux.js";
import type { Task } from "./browser/tasks.js";
import { transfer } from "./browser/transfer.js";
import { destinationDialog } from "./destination.js";
import { guideElement } from "./guide-element.js";
import { guideView } from "./guide-view.js";
import { aiGuide } from "./live/ai-ui.js";
import { deployments, openApp } from "./live/app-ui.js";
import { githubGuide } from "./live/ci-ui.js";
import { connectionPanel } from "./live/connection/ui.js";
import { inferenceControls } from "./live/inference-ui.js";
import {
	deployPool,
	isPlace,
	type Place,
	placeLabel,
	places,
} from "./live/pool.js";
import { type PlaceState, placeList, poolControls } from "./live/pool-ui.js";
import { sandboxControls } from "./live/sandbox/settings.js";
import {
	type App,
	apps,
	hasList,
	isApp,
	PROVIDERS,
	type Relay,
	type Workload,
} from "./live/types.js";
import { routeNodes } from "./route-nodes.js";
import { routingDialog } from "./routing-rules.js";

const press = (el: Element, value: boolean) =>
	el.setAttribute("aria-pressed", String(value));

function externalLink(text: string, href: string) {
	const link = document.createElement("a");
	link.textContent = text;
	link.href = href;
	link.target = "_blank";
	link.rel = "noreferrer";
	return link;
}

export async function startGuide() {
	const root = guideElement<HTMLElement>(document, "[data-guide]");
	const get = (selector: string) => guideElement<HTMLElement>(root, selector);
	const settingsDialog = routingDialog(root);
	root.addEventListener("pricesready", settingsDialog.refresh);
	const run = guideElement<HTMLButtonElement>(root, "[data-run]");

	const fullScreen = guideElement<HTMLAnchorElement>(
		root,
		"[data-full-screen]",
	);
	const closeApp = get("[data-close-app]");
	const viewApp = get("[data-view-app]");
	const appBar = get(".app-bar");
	const liveOn = get("[data-live-on]");
	const publishTerms = get("[data-publish-terms]");
	const label = guideElement(run, "span");

	const step = get("[data-step]");
	const message = get("[data-message]");
	const output = get("[data-output]");
	const preview = get("[data-preview]");
	const view = guideView(root, () => !preview.hidden);
	let arriving = false;
	let publishing = "";
	const base = root.dataset.base ?? "";
	if (!base) throw new Error("Missing examples URL.");
	const { result: local, storage } = await availableExamples(base);
	let temporaryTasks: Task[] = [];
	const tasks = transfer(root, base, () => temporaryTasks);
	const choices = new Set([...local, "gateway", "sandbox"]);
	if (!local.has("gateway"))
		get("[name=models] option[value=device]").setAttribute(
			"data-unavailable",
			"",
		);
	if (crypto.subtle) for (const app of apps) choices.add(app);
	const described = new Set(
		[...root.querySelectorAll<HTMLElement>("[data-described]")].flatMap(
			({ dataset }) => dataset.story ?? [],
		),
	);
	for (const id of described) choices.add(id);
	const seeds = new Map<string, number[]>();
	const publishState = consent("include-state");
	function consent(name: string) {
		return guideElement<HTMLInputElement>(root, `[name=${name}]`);
	}

	const copies = deployments(get("[data-copies]"), base);
	const dialog = destinationDialog(root);
	const boxes = sandboxControls(root, dialog, reset);
	const ci = githubGuide(root, output, highlight, dialog, reset);
	const ai = aiGuide(root, output, highlight);
	const inference = inferenceControls(root, dialog, base, () => {
		if (kind === "nod") refresh();
	});
	const companion = guideElement<HTMLAnchorElement>(root, "[data-live-link]");

	const connect = get("[data-connect]");
	const slot = get("[data-setup-slot]");
	const localCheck = get("[data-check-code]");
	localCheck.hidden = !local.has("sandbox");
	let kind: Workload | "ci" = "nod";
	let story = get("[data-story=nod]");
	let connected = false;
	const edge = root.hasAttribute("data-edge");
	const connections = connectionPanel(
		root,
		ci,
		root.hasAttribute("data-companion") && !edge,
		() => kind,
		() => {
			clearKeys();
			ci.invalidate();
			if (preview.hidden) reset();
		},
	);
	const cloudflareHandoff =
		root.hasAttribute("data-cloudflare-handoff") || !window.Worker;
	if (edge && cloudflareHandoff) {
		for (const button of root.querySelectorAll<HTMLElement>(
			"[data-host=cloudflare]",
		))
			button.textContent = "Cloudflare via desktop";
	}
	let revoke: (() => void) | undefined;
	let confirmed: string | undefined;
	const hosted = () =>
		!!story.querySelector("[data-host=cloudflare][aria-pressed=true]");
	const relayMissing = () => hosted() && !copies.find(kind, "cloudflare");
	const blocked = () =>
		!isApp(kind) &&
		((!connected && (kind === "sandbox" || hosted())) ||
			(edge && cloudflareHandoff && relayMissing()));
	function state(place: Place): PlaceState | undefined {
		if (place !== "browser")
			return copies.find(kind, place)?.verified ? "Live" : undefined;
		if (preview.hidden) return undefined;
		const panel = get(`[data-app=${kind}]`);
		if (panel.getAttribute("aria-busy") === "true") return "Starting";
		return panel.querySelector("[inert]") ? "Stopped" : "Live";
	}
	const live = (place: Place) => state(place) !== undefined;
	function headline(detail = ""): [string, string] {
		const online = places.filter((place) => state(place) === "Live");
		const here = state("browser");
		const elsewhere = online.length ? `Live on ${placeList(online)}. ` : "";
		if (here === "Starting")
			return [
				"Starting in this browser…",
				elsewhere +
					publishing +
					(get(`[data-app=${kind}]`).querySelector("[role=status]")
						?.textContent ?? detail),
			];
		if (here === "Stopped")
			return [
				"This browser couldn’t start the app",
				`${elsewhere}Close it and try again.`,
			];
		return [`Running on ${placeList(online)}`, detail];
	}
	function arrive() {
		if (!arriving || state("browser") !== "Live") return;
		arriving = false;
		if (!root.querySelector("dialog[open]")) view.show("app");
	}
	new MutationObserver((changes) => {
		if (!isApp(kind) || preview.hidden || root.dataset.state !== "done") return;
		if (changes.some(({ type }) => type === "attributes")) actions();
		else if (state("browser") !== "Starting") return;
		status("done", ...headline());
		arrive();
	}).observe(preview, {
		subtree: true,
		childList: true,
		attributes: true,
		attributeFilter: ["aria-busy"],
	});
	const pool = poolControls(
		root,
		dialog,
		{
			story: () => story,
			local: () => local.has(kind),
			companion: () => connected && !(edge && cloudflareHandoff),
			state,
		},
		refresh,
	);
	function rememberChoices() {
		const address = new URL(location.href);
		pool.handoff(address.searchParams, true);
		inference.handoff(address.searchParams, true);
		if (address.href !== location.href)
			history.replaceState(history.state, "", address);
	}
	function refresh() {
		if (!isApp(kind)) return reset();
		rememberChoices();
		const next = actions();
		if (state("browser") === "Starting") {
			publishing = next && `${next} `;
			status("done", ...headline());
		} else status("ready", "", next);
	}

	function highlight(id: string) {
		story.querySelectorAll<HTMLElement>("[data-target]").forEach((el, i) => {
			if (el.dataset.target !== id) return;
			el.setAttribute("data-routed", "");
			const map = el.closest(".route-map");
			for (const path of map?.querySelectorAll(`[data-path='${i}']`) ?? []) {
				path.setAttribute("data-traced", "");
				path.parentElement?.append(path);
			}
		});
	}
	function clearKeys() {
		ai.gateway.clear();
		boxes.clear();
		for (const el of root.querySelectorAll<HTMLInputElement>(
			'input[type="password"]',
		))
			el.value = "";
	}
	function busy(value: boolean) {
		if (value) publishing = "";
		get(".guide-menu").inert = value;
		get("[data-open-connections]").inert = value;

		story.inert = value;
		for (const tool of root.querySelectorAll<HTMLElement>("[data-tools]"))
			tool.inert = value;
		get("[data-consent]").inert = value;
		closeApp.inert = value;
		run.disabled = value;
		run.setAttribute("aria-busy", String(value));
	}
	function status(progress: string, title: string, detail: string) {
		const failed =
			progress === "done" && isApp(kind) && state("browser") === "Stopped";
		root.dataset.state = failed ? "error" : progress;
		step.textContent = title;
		message.textContent = detail;
		if (isApp(kind)) liveOn.textContent = `${title}. ${detail}`;
		const waitingForResult =
			!isApp(kind) &&
			(progress === "checking" || progress === "routing") &&
			!output.hasChildNodes() &&
			kind !== "ci";
		output.setAttribute("aria-busy", String(waitingForResult));
		output.hidden = !output.hasChildNodes() && !waitingForResult;
	}
	function failure(error: Error | undefined) {
		status(
			"error",
			"Couldn’t finish",
			error instanceof Error ? error.message : "Please try again.",
		);
	}
	function appActions(app: App): [string, string] {
		const provision = pool.update();
		for (const el of story.querySelectorAll(
			"[data-target][data-routed],[data-path][data-traced]",
		)) {
			el.removeAttribute("data-routed");
			el.removeAttribute("data-traced");
		}
		for (const el of story.querySelectorAll<HTMLElement>("[data-target]")) {
			const place = el.dataset.target;
			if (isPlace(place) && live(place)) highlight(place);
		}
		const pending = provision
			.map(({ place }) => place)
			.filter((place) => !live(place));
		const open = !preview.hidden;
		const clouds = pending.filter((place) => place !== "browser");
		const agreements = clouds.filter((place) => !pool.key(place));
		const verb =
			open || !pending.includes("browser") ? "Deploy app" : "Run app";
		const free = app === "nod" ? inference.free() : [];
		const elsewhere = !clouds.length && !inference.usesFree();
		const accepted = [
			...agreements.map((place) => PROVIDERS[place]),
			...free.map(({ name, keys, privacy }) => ({
				label: name,
				terms: keys,
				privacy,
			})),
		];
		publishTerms.hidden = !accepted.length || !pending.length;
		publishTerms.replaceChildren(
			`${free.length && elsewhere ? "Full screen leaves your key out and" : verb} accepts `,
			...accepted.flatMap(({ label, terms, privacy }, i) => {
				return [
					i ? ", " : "",
					`${label}’s `,
					externalLink("terms", terms),
					" and ",
					externalLink("privacy policy", privacy),
				];
			}),
			". ",
			free.length ? "Free models may train on your chats. " : "",
			"Turn a target off to skip it.",
		);
		get("[data-consent]").hidden = !clouds.length && publishTerms.hidden;
		closeApp.hidden = viewApp.hidden = !open;
		if (open) appBar.append(fullScreen);
		else closeApp.before(fullScreen);
		fullScreen.hidden =
			(!open && !pending.includes("browser")) ||
			(app === "nod" && open && state("browser") !== "Live");
		const saved = new URLSearchParams();
		inference.handoff(saved, app === "nod");
		fullScreen.href = `${base}app/${saved.size ? `?${saved}` : ""}#${app}`;
		run.hidden = !pending.length && provision.length > 0;
		run.disabled = !provision.length;
		if (!provision.length)
			return ["Run app", "Turn on a target above to run this app."];
		if (!pending.length) return ["Run app", ""];
		return [
			verb,
			clouds.length
				? `Publishes a public copy on ${placeList(clouds)}.`
				: (story.dataset.startNote ?? ""),
		];
	}
	const hostingModel = () =>
		kind === "nod"
			? inference.model()
			: kind === "agent"
				? ({ kind: "local" } as const)
				: undefined;
	function withdraw() {
		const open = ["cloudflare", "include-state", "include-tasks"]
			.map(consent)
			.filter(({ checked }) => checked);
		for (const box of open) box.checked = false;
		return open.length > 0;
	}
	function planChanged() {
		const terms = isApp(kind) ? pool.terms(kind, hostingModel()) : undefined;
		const changed = terms !== confirmed;
		confirmed = terms;
		return changed && withdraw();
	}
	const describing = () => story.hasAttribute("data-described");
	function actions() {
		if (describing()) return "";
		const app = isApp(kind) ? kind : undefined;
		planChanged();
		const seed = seeds.get(kind);
		get("[data-import-state]").hidden = !seed;
		get("[data-import-label]").textContent =
			kind === "workerd"
				? "Bring my bookings (" +
					(seed?.[0] ?? 0) +
					" matinee, " +
					(seed?.[1] ?? 0) +
					" evening)"
				: "Start with my packed items";
		const consentRequired = !app && relayMissing() && !blocked();
		const relay = hosted() && copies.find(kind, "cloudflare");
		companion.hash = kind;
		const address = new URL(companion.href);
		if (kind === "gateway" && hosted())
			address.searchParams.set("publish", "gateway");
		else address.searchParams.delete("publish");
		pool.handoff(address.searchParams, !!app);
		inference.handoff(address.searchParams, kind === "nod");
		ai.gateway.handoff(address, kind === "gateway" && hosted());
		boxes.handoff(address.searchParams, kind === "sandbox");
		companion.href = address.href;
		get("[data-carry]").hidden = !seed;
		function handoff() {
			const hash = new URLSearchParams();
			if (seed && consent("carry").checked) hash.set("start", seed.join(","));
			address.hash = kind + (hash.size ? `?${hash}` : "");
			companion.href = address.href;
		}
		consent("carry").onchange = handoff;
		handoff();
		get("[data-connect-heading]").textContent =
			edge && cloudflareHandoff && relayMissing()
				? "Use the desktop companion for Cloudflare"
				: "Connect your service";
		const needsSetup = kind === "sandbox" && blocked();
		const inDialog = needsSetup || !!app;
		if (inDialog && !slot.contains(connect)) slot.append(connect);
		if (!inDialog && slot.contains(connect))
			get(".guide-action").before(connect);
		connect.hidden = !app && !blocked();
		get("[data-connect-heading]").hidden = inDialog;
		const setup = root.querySelector("[data-copy-setup]");
		if (setup) setup.textContent = "Copy setup link for desktop";
		root.toggleAttribute("data-offline", blocked());
		root.toggleAttribute("data-deploying", consentRequired);
		get(".guide-action").hidden = blocked() && !needsSetup;
		get("[data-import-tasks]").hidden = !hasList(kind);
		get("[data-take-tasks]").hidden =
			!hasList(kind) || (!storage && !temporaryTasks.length);
		get("[data-consent]").hidden = !consentRequired;
		get("[data-relay-consent]").hidden = !consentRequired;
		publishTerms.hidden = true;
		get("[data-ci-help]").hidden = kind !== "ci";
		if (!connected || edge)
			guideElement<HTMLAnchorElement>(root, "[data-workflow]").href =
				`${base}hobo-example.yml`;
		ai.settings();
		const candidate = kind === "sandbox" ? boxes.update() : "";
		for (const field of story.querySelectorAll<HTMLInputElement>(
			".guide-fields input, .guide-fields select, .guide-fields textarea",
		))
			field.disabled = blocked() && kind !== "gateway";
		copies.show(kind, refresh);
		closeApp.hidden = viewApp.hidden = fullScreen.hidden = true;
		run.hidden = false;
		run.disabled =
			(blocked() && !needsSetup) ||
			(!needsSetup && consentRequired && !consent("cloudflare").checked);
		let next: string[];
		if (app) next = appActions(app);
		else if (kind === "sandbox" && !candidate) {
			next = [
				"Review rules",
				"No provider fits. Check your rules, budget and provider settings.",
			];
		} else if (needsSetup) {
			next = [
				"Set up providers",
				"Run with your own keys in the desktop companion.",
			];
		} else if (kind === "ci") next = ci.ready();
		else if (consentRequired)
			next = [
				"Deploy relay",
				"First deploy HoBo to Cloudflare. Then run the example.",
			];
		else if (relay && !relay.verified) {
			run.hidden = true;
			next = ["", "Check the deployment below before running."];
		} else if (kind === "sandbox" && !boxes.hasKeys()) {
			next = ["Add API key", "Select a provider to add its key for one run."];
		} else next = ai.ready(kind, hosted());
		label.textContent = next[0] ?? "";
		return next[1] ?? "";
	}
	function reset() {
		ai.gateway.reset();
		revoke?.();
		revoke = undefined;
		arriving = false;
		view.reset();
		preview.hidden = true;
		preview.querySelector("iframe")?.remove();
		for (const panel of preview.querySelectorAll<HTMLElement>("[data-app]"))
			panel.hidden = true;
		output.replaceChildren();
		for (const item of root.querySelectorAll(
			":is([data-routed],[data-traced]):not([data-inference],[data-inference-path])",
		)) {
			item.removeAttribute("data-routed");
			item.removeAttribute("data-traced");
		}
		status("ready", "", actions());
	}
	function showStory(id: string) {
		story = get(`[data-story="${id}"]`);
		get("[data-app-name]").textContent = get(
			`[data-pick="${id}"] strong`,
		).textContent;
		for (const tool of root.querySelectorAll<HTMLElement>("[data-tools]"))
			tool.hidden = tool.dataset.tools !== id;
		for (const pick of root.querySelectorAll<HTMLElement>("[data-pick]"))
			if (pick.dataset.pick === id) pick.setAttribute("aria-current", "true");
			else pick.removeAttribute("aria-current");
		for (const section of root.querySelectorAll<HTMLElement>("[data-story]"))
			section.hidden = section !== story;
	}
	async function select(id: string) {
		settingsDialog.close();
		root
			.querySelector<HTMLDialogElement>("[data-settings-panel][open]")
			?.close();
		if (!choices.has(id)) {
			const first =
				root.querySelector<HTMLElement>("[data-pick]")?.dataset.pick;
			if (!first) return;
			id = first;
			if (location.hash && !document.getElementById(location.hash.slice(1)))
				history.replaceState(
					null,
					"",
					`${location.pathname + location.search}#${id}`,
				);
		}

		const describes = described.has(id);
		if (describes) {
			clearKeys();
			consent("cloudflare").checked = false;
			ci.invalidate();
			reset();
			showStory(id);
		}
		root.toggleAttribute("data-describing", describes);
		if (!isApp(id) && id !== "ci" && id !== "gateway" && id !== "sandbox")
			return;
		showStory(id);
		if (kind !== id) {
			for (const field of ["carry", "include-state", "include-tasks"])
				consent(field).checked = false;
			consent("task-file").value = "";
		}
		kind = id;
		clearKeys();
		consent("cloudflare").checked = false;
		ci.invalidate();

		reset();
		if (id === "ci" && connected && !edge && ci.account()) {
			busy(true);
			try {
				await ci.connect();
				reset();
			} catch (error) {
				failure(error instanceof Error ? error : undefined);
			} finally {
				busy(false);
			}
		}
	}
	async function deployRelay(relay: Relay) {
		status(
			"checking",
			"1 of 3 · Request temporary access",
			"Authorizing and uploading on Cloudflare…",
		);
		try {
			let copy = await copies.publish(relay, "cloudflare", { server: true });
			copies.show(kind, refresh);
			if (copy.url) {
				status(
					"routing",
					"2 of 3 · Check the deployment",
					"Waiting for Cloudflare to serve your copy…",
				);
				copy = await copies.verify(copy.id);
			}
			if (!copy.verified)
				throw new Error(
					"Cloudflare hasn’t confirmed the deployment. Check the claim below.",
				);
		} finally {
			consent("cloudflare").checked = false;
		}
		return ["3 of 3 · Your relay is online", ai.ready(relay, true)[1] ?? ""];
	}
	async function openHere(app: App) {
		status("routing", "Starting in this browser…", "");
		const panel = get(`[data-app=${app}]`);
		preview.hidden = false;
		try {
			const opened = await openApp(
				base,
				app,
				panel,
				{
					storage,
					tasks: temporaryTasks,
					changed: (tasks) => {
						temporaryTasks = tasks;
					},
				},
				(data) => seeds.set(app, data),
			);
			revoke = opened.close;
			return opened.detail;
		} catch (error) {
			preview.hidden = panel.hidden = true;
			throw error;
		}
	}
	async function publishTo(
		app: App,
		place: Exclude<Place, "browser">,
		list: Task[] | undefined,
	) {
		const where = placeLabel(place);
		status("checking", `Deploying to ${where}…`, "");
		const token = pool.key(place);
		let copy =
			copies.find(app, place) ??
			(await copies.publish(app, place, {
				tasks: list,
				seed: publishState.checked ? seeds.get(app) : undefined,
				token,
				inference: app === "nod" ? inference.saved() : undefined,
				server: connected && !token,
			}));
		if (copy.url && !copy.verified) {
			status("routing", `Checking ${where}…`, "");
			copy = await copies.verify(copy.id);
		}
		copies.show(app, refresh);
		if (!copy.verified)
			throw new Error(`${where} hasn’t confirmed the deployment.`);
	}
	async function deployApp(app: App) {
		pool.retry();
		arriving = true;
		const publishing = pool
			.plan()
			.provision.some(({ place }) => place !== "browser" && !live(place));
		const list = publishing && hasList(app) ? await tasks() : undefined;
		const problems: string[] = [];
		let detail = "";
		const done = await deployPool(
			pool.plan,
			async (place) => {
				if (live(place)) return;
				if (place === "browser") detail = await openHere(app);
				else await publishTo(app, place, list);
				pool.update();
				highlight(place);
			},
			(place, error) => {
				pool.fail(place);
				problems.push(error.message);
			},
		);
		if (!done.length)
			throw new Error(problems.join(" ") || "Turn on a target to continue.");
		return headline(
			problems.length ? `${problems.join(" ")} HoBo routed around it.` : detail,
		);
	}
	async function execute() {
		if (kind === "ci") return ci.run();
		if (isApp(kind)) return deployApp(kind);
		if (relayMissing()) return deployRelay(kind);
		const id = hosted() ? copies.find(kind, "cloudflare")?.id : "";
		if (id === undefined)
			throw new Error("Your relay expired. Deploy a new copy.");
		return kind === "gateway"
			? ai.ask(id)
			: ai.calculate(id, boxes.input(), boxes.saved());
	}

	busy(true);
	if (edge || root.hasAttribute("data-companion")) {
		try {
			await copies.load();
			connected = true;
		} catch {}
	}
	await copies.restore().catch(() => undefined);
	busy(false);
	if (connected && !edge) {
		choices.add("ci");
	}
	const checking = get("[data-checking]");
	const layout = get(".guide-layout");
	for (const pick of root.querySelectorAll<HTMLElement>("[data-pick]")) {
		if (!choices.has(pick.dataset.pick ?? "")) pick.remove();
	}
	for (const group of root.querySelectorAll(".catalog-group"))
		if (!group.querySelector("[data-pick]")) group.remove();
	if (!choices.size) {
		layout.hidden = true;
		checking.textContent =
			"No examples can run in this browser. Open this page in an up-to-date browser with WebAssembly enabled.";
		return;
	}

	const params = new URLSearchParams(location.search);
	const copySetup = root.querySelector<HTMLButtonElement>("[data-copy-setup]");
	if (copySetup)
		copySetup.onclick = async () => {
			try {
				await navigator.clipboard.writeText(companion.href);
				copySetup.textContent =
					"Copied. Open on your computer after starting HoBo.";
			} catch {
				copySetup.textContent =
					"Copy the link above to use it on your computer.";
			}
		};
	const [requested, details] = location.hash.slice(1).split("?");
	const carried = new URLSearchParams(details).get("start");
	if (
		requested &&
		carried &&
		((requested === "native" && /^[0-7]$/.test(carried)) ||
			(requested === "workerd" && /^[0-8],[0-8]$/.test(carried)))
	) {
		seeds.set(requested, carried.split(",").map(Number));
		history.replaceState(
			null,
			"",
			`${location.pathname + location.search}#${requested}`,
		);
	}
	pool.restore(params);
	inference.restore(params);
	if (requested === "sandbox") boxes.restore(params);
	if (requested === "gateway") ai.gateway.restore(params);
	if (edge && connected)
		get("[data-story=sandbox] [data-host=local]").textContent = "This site";
	if (!connected || edge) {
		ai.browserOnly();
		ci.browserOnly(base);
	}
	if (
		copies.find("gateway", "cloudflare") ||
		new URLSearchParams(location.search).get("publish") === "gateway"
	) {
		for (const button of root.querySelectorAll<HTMLElement>(
			"[data-story=gateway] [data-host]",
		))
			press(button, button.dataset.host === "cloudflare");
	}
	reset();
	await select(requested || (params.has("github") ? "ci" : "nod"));
	await connections.ready();
	reset();
	checking.hidden = true;
	layout.inert = false;
	layout.setAttribute("aria-busy", "false");
	function openExample(id: string) {
		if (!choices.has(id) || id === story.dataset.story) return;
		history.pushState(null, "", `${location.pathname}#${id}`);
		rememberChoices();
		void select(id);
		guideElement(story, "h2").focus({ preventScroll: true });
		if (get("#example").getBoundingClientRect().top < 0)
			get(".guide-detail").scrollIntoView({
				block: "start",
				behavior: "instant",
			});
	}
	function followAddress() {
		rememberChoices();
		const id = location.hash.slice(1).split("?")[0] || "nod";
		const anchor = !choices.has(id) && document.getElementById(id);
		if (id === story.dataset.story || anchor) return;
		if (run.getAttribute("aria-busy") === "true")
			history.replaceState(
				history.state,
				"",
				`${location.pathname + location.search}#${kind}`,
			);
		else void select(id);
	}
	window.addEventListener("popstate", followAddress);
	window.addEventListener("hashchange", followAddress);
	function configure(target?: string) {
		if (target && kind === "ci") return ci.configure(target);
		if (target && kind === "sandbox") return boxes.open(target);
		if (target) return pool.open(target);
		const config =
			kind === "gateway"
				? ai.routing()
				: kind === "ci"
					? ci.routing()
					: kind === "sandbox"
						? boxes.routing()
						: pool.routing(kind, hostingModel());
		const scope = get(`[data-pick=${kind}] strong`).textContent ?? "";
		settingsDialog.open(scope, config, () => {
			ci.invalidate();
			consent("cloudflare").checked = false;
			refresh();
		});
	}
	routeNodes(root, openExample, configure, (target) => {
		if (target) return inference.open(target);
		settingsDialog.open("HoBo AI", inference.routing(), () => {});
	});
	for (const button of root.querySelectorAll<HTMLElement>("button[data-host]"))
		button.addEventListener("click", () => {
			for (const item of story.querySelectorAll("[data-host]"))
				press(item, item === button);
			clearKeys();
			consent("cloudflare").checked = false;
			reset();
		});
	root.addEventListener("input", (event) => {
		if (
			!(event.target instanceof Element) ||
			event.target.closest(
				"[data-connections],[data-config],[data-routing],[data-policy],[data-destination]",
			) ||
			preview.contains(event.target)
		)
			return;
		ci.invalidate();
		if (event.target instanceof HTMLSelectElement) clearKeys();
		refresh();
	});
	closeApp.onclick = () => {
		reset();
		run.focus({ preventScroll: true });
	};
	viewApp.onclick = () => view.show("app");
	fullScreen.addEventListener("click", () => {
		if (kind === "workerd" && !preview.hidden) setTimeout(reset);
	});
	localCheck.onclick = async () => {
		if (kind !== "sandbox") return;
		reset();
		busy(true);
		get(".guide-action").hidden = false;
		try {
			status(
				"routing",
				"Starting local Linux…",
				"First run downloads about 13 MB. No provider is contacted.",
			);
			const [title, detail] = await runLinux(base, output, (line) =>
				status("routing", "Checking locally", line),
			);
			status("done", title ?? "", detail ?? "");
		} catch (error) {
			failure(error instanceof Error ? error : undefined);
		} finally {
			busy(false);
			actions();
		}
	};
	run.addEventListener("click", async () => {
		if (kind === "sandbox") {
			const candidate = boxes.update();
			if (!candidate)
				return guideElement<HTMLButtonElement>(
					story,
					"[data-node=route]",
				).click();
			if (blocked())
				return dialog.open(
					"setup",
					"Set up sandbox providers",
					"Add API keys on your computer. The link carries only your provider choices, rules and budget.",
					undefined,
					() => true,
				);
			if (!relayMissing() && !boxes.hasKeys()) return boxes.open(candidate);
		}
		if (kind === "gateway" && !relayMissing() && ai.priceOnly())
			return ai.gateway.open();
		if (!isApp(kind) && (kind !== "ci" || ci.state() !== "routing")) reset();
		if (run.disabled || run.hidden) return;
		if (planChanged())
			return status(
				"routing",
				"Your hosting plan changed",
				"Choose again what to bring, then continue.",
			);
		busy(true);
		label.textContent = "Working…";
		status(
			"checking",
			kind === "ci"
				? "Contacting GitHub…"
				: isApp(kind)
					? "Routing your app…"
					: "Routing…",
			kind === "gateway"
				? "Checking available models…"
				: kind === "sandbox"
					? "Checking where to run the calculation…"
					: "",
		);
		try {
			const result = await execute();
			clearKeys();
			const hint = actions();
			status(
				kind === "ci" ? ci.state() : "done",
				result?.[0] ?? "",
				result?.[1] ?? hint,
			);
			arrive();
		} catch (error) {
			clearKeys();
			actions();
			failure(error instanceof Error ? error : undefined);
		} finally {
			busy(false);
			actions();
		}
	});
}
