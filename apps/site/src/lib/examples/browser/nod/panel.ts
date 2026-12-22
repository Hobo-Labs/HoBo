import { guideElement } from "../../guide-element.js";
import { type NodPlaces, type NodSession, startNod } from "./host.js";

function control<Tag extends "a" | "button">(tag: Tag, text: string) {
	const element = document.createElement(tag);
	element.textContent = text;
	return element;
}

const masked = "••••••••••••••••";

function ownerKey(session: NodSession, key: string) {
	const bar = document.createElement("div");
	bar.className = "nod-key";
	const label = document.createElement("span");
	label.id = "nod-key-label";
	label.className = "nod-key-label";
	label.textContent = "Owner key";
	const value = document.createElement("code");
	value.setAttribute("aria-labelledby", label.id);
	value.textContent = masked;
	const actions = document.createElement("div");
	actions.className = "copy-actions";
	const copy = control("button", "Copy");
	copy.type = "button";
	copy.onclick = async () => {
		await navigator.clipboard.writeText(key);
		copy.textContent = "Copied";
	};
	const reveal = control("button", "Show");
	reveal.type = "button";
	reveal.setAttribute("aria-pressed", "false");
	reveal.onclick = () => {
		const hidden = value.textContent === masked;
		value.textContent = hidden ? key : masked;
		reveal.textContent = hidden ? "Hide" : "Show";
		reveal.setAttribute("aria-pressed", String(hidden));
	};
	const open = control("a", "Open in a new tab");
	open.href = session.url;
	open.target = "_blank";
	open.rel = "noreferrer";
	actions.append(copy, reveal, open);
	bar.append(label, value, actions);
	return bar;
}

let closing = Promise.resolve("");

export function mountNod(
	view: HTMLElement,
	status: HTMLElement,
	places: NodPlaces,
	settled: () => void,
) {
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
			},
			stop.signal,
		);
		if (stop.signal.aborted) return running.stop();
		session = running;
		const key = await running.ownerKey();
		if (stop.signal.aborted) return;
		const frame = document.createElement("iframe");
		frame.className = "nod-frame";
		frame.title = "Nod";
		frame.src = running.url;
		frame.allow = "clipboard-write";
		frame.referrerPolicy = "no-referrer";
		view.replaceChildren(ownerKey(running, key), frame);
		status.textContent = `Nod is running. Sign in with the owner key. ${unsaved}`;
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
