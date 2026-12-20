import { type NodSession, startNod } from "./host.js";

export type NodReport = (title: string, detail: string) => void;

function control<Tag extends "a" | "button">(tag: Tag, text: string) {
	const element = document.createElement(tag);
	element.textContent = text;
	return element;
}

function claim(session: NodSession, key: string) {
	const panel = document.createElement("div");
	panel.className = "nod-claim";
	const intro = document.createElement("p");
	intro.textContent =
		"This Nod is yours. Sign in with the owner key below. It stays in this browser profile with your chats.";
	const actions = document.createElement("div");
	actions.className = "copy-actions";
	const copy = control("button", "Copy owner key");
	copy.type = "button";
	copy.onclick = async () => {
		await navigator.clipboard.writeText(key);
		copy.textContent = "Owner key copied";
	};
	const reveal = control("button", "Show owner key");
	reveal.type = "button";
	const shown = document.createElement("code");
	shown.hidden = true;
	shown.textContent = key;
	reveal.onclick = () => {
		shown.hidden = !shown.hidden;
		reveal.textContent = shown.hidden ? "Show owner key" : "Hide owner key";
	};
	const open = control("a", "Open Nod in a new tab");
	open.href = session.url;
	open.target = "_blank";
	open.rel = "noreferrer";
	actions.append(copy, reveal, open);
	panel.append(intro, actions, shown);
	return panel;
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
			output.replaceChildren(claim(session, await session.ownerKey()), frame);
			return [
				"Nod is running in this browser",
				"Sign in with your owner key. Nod keeps its data on this device until you clear the site's storage.",
			];
		},
		async stop() {
			const running = session;
			session = undefined;
			output.replaceChildren();
			await running?.stop();
		},
	};
}
