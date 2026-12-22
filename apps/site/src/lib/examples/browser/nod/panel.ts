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
	let starting: Promise<[string, string]> | undefined;
	let generation = 0;
	return {
		running: () => session !== undefined || starting !== undefined,
		starting: () => starting !== undefined,
		start(report: NodReport): Promise<[string, string]> {
			const current = ++generation;
			let model = "";
			let step = "";
			const show = () => {
				if (current !== generation) return;
				report(
					"Starting Nod in this browser",
					[step, model].filter(Boolean).join(" · "),
				);
			};
			const work = (async (): Promise<[string, string]> => {
				const running = await startNod(base, {
					step(text) {
						step = text;
						show();
					},
					model(percent) {
						model = percent >= 100 ? "Model ready" : `Model ${percent}%`;
						show();
					},
				});
				if (current !== generation) {
					await running.stop();
					return ["", ""];
				}
				session = running;
				let key: string;
				try {
					key = await running.ownerKey();
					if (session !== running)
						throw new Error("Nod stopped while starting.");
				} catch (error) {
					if (session === running) {
						session = undefined;
						try {
							await running.stop();
						} catch {
							throw new Error(
								"Nod could not finish starting or save its data while stopping.",
							);
						}
					}
					throw error;
				}
				const frame = document.createElement("iframe");
				frame.className = "nod-frame";
				frame.title = "Nod";
				frame.src = running.url;
				frame.allow = "clipboard-write";
				frame.referrerPolicy = "no-referrer";
				output.dataset.app = "nod";
				output.replaceChildren(ownerKey(running, key), frame);
				return ["Nod is running", "Sign in with the owner key below."];
			})();
			const pending = work.finally(() => {
				if (starting === pending) starting = undefined;
			});
			starting = pending;
			return pending;
		},
		async stop() {
			generation++;
			const pending = starting;
			const running = session;
			session = undefined;
			if (output.dataset.app === "nod") {
				delete output.dataset.app;
				output.replaceChildren();
			}
			if (running && pending) {
				const [, stopped] = await Promise.allSettled([pending, running.stop()]);
				if (stopped.status === "rejected") throw stopped.reason;
			} else if (running) await running.stop();
			else if (pending) await pending;
		},
	};
}
