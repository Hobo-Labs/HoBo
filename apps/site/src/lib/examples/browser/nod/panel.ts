import { type NodSession, startNod } from "./host.js";

export type NodReport = (title: string, detail: string) => void;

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

export function nodPanel(output: HTMLElement, base: string) {
	let session: NodSession | undefined;
	return {
		running: () => session !== undefined,
		async start(report: NodReport): Promise<[string, string]> {
			let model = "";
			let step = "";
			const show = () =>
				report(
					"Starting Nod in this browser",
					[step, model].filter(Boolean).join(" · "),
				);
			session = await startNod(base, {
				step(text) {
					step = text;
					show();
				},
				model(percent) {
					model = percent >= 100 ? "Model ready" : `Model ${percent}%`;
					show();
				},
			});
			const frame = document.createElement("iframe");
			frame.className = "nod-frame";
			frame.title = "Nod";
			frame.src = session.url;
			frame.allow = "clipboard-write";
			frame.referrerPolicy = "no-referrer";
			output.dataset.app = "nod";
			output.replaceChildren(
				ownerKey(session, await session.ownerKey()),
				frame,
			);
			return ["Nod is running", "Sign in with the owner key below."];
		},
		async stop() {
			const running = session;
			session = undefined;
			delete output.dataset.app;
			output.replaceChildren();
			await running?.stop();
		},
	};
}
