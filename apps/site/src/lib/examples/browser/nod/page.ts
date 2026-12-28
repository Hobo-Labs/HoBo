import { savedRoutes } from "@hobo/ai/model-plan";
import { guideElement } from "../../guide-element.js";
import { modelRoutes } from "./model-choice.js";
import { mountNod } from "./panel.js";

const run = guideElement<HTMLButtonElement>(document, "[data-run]");
const status = guideElement<HTMLElement>(document, "[role=status]");
const view = guideElement<HTMLElement>(document, "[data-nod]");
const places = {
	assets: new URL("../", import.meta.url).href,
	scope: new URL("/nod-app/", location.href).href,
};
modelRoutes.set(savedRoutes(view.dataset.inference ?? "ai=private"));
let close: (() => void) | undefined;

run.onclick = () => {
	if (close) {
		close();
		close = undefined;
		run.textContent = "Run Nod";
		status.textContent = "Nod is closed. Your chats stay on this device.";
		return;
	}
	run.textContent = "Close Nod";
	close = mountNod(view, status, places, () => {});
};
run.disabled = false;
