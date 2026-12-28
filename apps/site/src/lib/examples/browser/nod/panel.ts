import { inferenceName } from "@hobo/ai/model-plan";
import { guideElement } from "../../guide-element.js";
import { type NodPlaces, type NodSession, startNod } from "./host.js";

let closing = Promise.resolve("");

export function nodFrame(url: string) {
	const frame = document.createElement("iframe");
	frame.className = "nod-frame";
	frame.title = "Nod";
	frame.src = url;
	frame.allow = "clipboard-write";
	frame.referrerPolicy = "no-referrer";
	return frame;
}

export function mountNod(
	view: HTMLElement,
	status: HTMLElement,
	places: NodPlaces,
	settled: () => void,
) {
	view.inert = true;
	const stop = new AbortController();
	const earlier = closing;
	let session: NodSession | undefined;
	async function launch() {
		status.textContent = "Checking for an open Nod session…";
		const unsaved = await earlier;
		stop.signal.throwIfAborted();
		let model = "";
		let step = "Starting Nod…";
		const show = () => {
			if (!stop.signal.aborted)
				status.textContent = [step, model].filter(Boolean).join(" · ");
		};
		show();
		const running = await startNod(
			places,
			{
				step(text) {
					step = text;
					show();
				},
				model(percent) {
					model = percent >= 100 ? "Model ready" : `Model ${percent}%`;
					show();
				},
				harness(text) {
					step = text || "Nod is running.";
					show();
				},
				answered({ answered }) {
					if (!session) return;
					step = answered
						? `Nod is running. ${inferenceName(answered)} answered.`
						: "Nod is running. No model could answer.";
					model = "";
					show();
				},
			},
			stop.signal,
		);
		if (stop.signal.aborted) return running.stop();
		session = running;
		view.replaceChildren(nodFrame(running.url));
		view.inert = false;
		status.textContent = `Nod is running. ${unsaved}`.trim();
	}
	function finish() {
		const running = session;
		session = undefined;
		return running?.stop();
	}
	const opened = launch()
		.catch(async (error) => {
			if (stop.signal.aborted) return;
			await finish()?.catch(() => undefined);
			if (!stop.signal.aborted)
				status.textContent =
					error instanceof Error ? error.message : "Nod could not start.";
		})
		.finally(() => {
			if (!stop.signal.aborted) settled();
		});
	return () => {
		stop.abort();
		view.inert = true;
		view.replaceChildren();
		closing = Promise.all([earlier, opened, finish()]).then(
			([unsaved]) => unsaved,
			(error) => (error instanceof Error ? error.message : String(error)),
		);
	};
}

export function nod(panel: HTMLElement, base: string) {
	const status = guideElement<HTMLElement>(panel, "[role=status]");
	status.dataset.note ??= status.textContent ?? "";
	const note = status.dataset.note;
	const close = mountNod(
		guideElement(panel, "[data-nod]"),
		status,
		{ assets: base, scope: `${base}nod-app/` },
		() => panel.setAttribute("aria-busy", "false"),
	);
	return () => {
		close();
		status.textContent = note;
	};
}
