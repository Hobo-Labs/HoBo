import { availableExamples } from "./browser/available.js";
import { nodDisk } from "./browser/nod/guest.js";
import { modelRoutes } from "./browser/nod/model-choice.js";
import { savedRoutes } from "./browser/nod/model-plan.js";
import { nodFrame } from "./browser/nod/panel.js";
import type { Task } from "./browser/tasks.js";
import { guideElement } from "./guide-element.js";
import { openApp } from "./live/app-ui.js";
import { isApp } from "./live/types.js";

async function nodIsOpen() {
	const locks = await navigator.locks?.query();
	return !!locks?.held?.some(({ name }) => name === nodDisk);
}

function joinNod(root: HTMLElement, status: HTMLElement, base: string) {
	const view = guideElement<HTMLElement>(root, "[data-nod]");
	guideElement<HTMLElement>(root, "[data-preview]").hidden = false;
	guideElement<HTMLElement>(root, "[data-app=nod]").hidden = false;
	view.inert = false;
	view.replaceChildren(nodFrame(`${base}nod-app/`));
	status.textContent = "";
	void navigator.locks.request(nodDisk, { mode: "shared" }, () => {
		location.reload();
	});
}

export async function startAppScreen() {
	const root = guideElement<HTMLElement>(document, "[data-app-screen]");
	const status = guideElement<HTMLElement>(root, "[data-app-status]");
	const base = root.dataset.base ?? "";
	const id = location.hash.slice(1);
	window.addEventListener("hashchange", () => location.reload());
	if (!isApp(id)) return location.replace(base);
	const panel = guideElement<HTMLElement>(root, `[data-app=${id}]`);
	const name = panel.dataset.name ?? "";
	document.title = `${name} · HoBo`;
	guideElement(root, "h1").textContent = name;
	guideElement<HTMLAnchorElement>(root, "[data-back]").href = `${base}#${id}`;
	status.textContent = "Starting…";
	try {
		const preview = guideElement<HTMLElement>(root, "[data-preview]");
		if (!preview.dataset.browserApps?.split(" ").includes(id))
			throw new Error(
				"This app is unavailable in the browser. Go back to check its deployment targets.",
			);
		if (id === "nod" && (await nodIsOpen())) return joinNod(root, status, base);
		const { result, storage } = await availableExamples(base);
		if (!result.has(id))
			throw new Error(
				"This browser can’t run this app. Go back and deploy it to a cloud.",
			);
		if (id === "nod") modelRoutes.set(savedRoutes(location.search));
		let tasks: Task[] = [];
		preview.hidden = false;
		await openApp(
			base,
			id,
			panel,
			{
				storage,
				tasks,
				changed: (next) => {
					tasks = next;
				},
			},
			() => {},
		);
		status.textContent = "";
	} catch (error) {
		status.textContent =
			error instanceof Error ? error.message : "Reload to try again.";
	}
}
