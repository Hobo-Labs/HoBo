import { guideElement } from "./guide-element.js";

type View = "app" | "routing";

export function guideView(root: HTMLElement, running: () => boolean) {
	const back = guideElement<HTMLElement>(root, "[data-view-routing]");
	const forward = guideElement<HTMLElement>(root, "[data-view-app]");
	const page = document.documentElement;
	const still = window.matchMedia("(prefers-reduced-motion: reduce)");
	let current: View = "routing";
	const inHistory = () => history.state?.view === "app";

	function render() {
		root.dataset.view = current;
		(current === "app" ? back : forward).focus({ preventScroll: true });
		const stage = guideElement<HTMLElement>(root, "#example");
		if (stage.getBoundingClientRect().top < 0)
			stage.scrollIntoView({ block: "start", behavior: "instant" });
	}
	function slide(next: View) {
		if (current === next) return;
		current = next;
		if (still.matches || !document.startViewTransition) return render();
		page.dataset.slide = next;
		const move = document.startViewTransition(render);
		move.ready.catch(() => undefined);
		void move.finished.finally(() => {
			if (current === next) delete page.dataset.slide;
		});
	}
	window.addEventListener("popstate", () =>
		slide(inHistory() && running() ? "app" : "routing"),
	);
	back.addEventListener("click", () => {
		if (inHistory()) history.back();
		else slide("routing");
	});
	return {
		show(next: View) {
			if (next === "app" && !inHistory())
				history.pushState({ view: "app" }, "", location.href);
			slide(next);
		},
		reset() {
			if (current === "app" && inHistory()) history.replaceState(null, "");
			current = "routing";
			root.dataset.view = current;
		},
	};
}
