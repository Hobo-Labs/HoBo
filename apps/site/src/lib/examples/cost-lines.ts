import type { CostView } from "./live/hosting-costs.js";

function element<Tag extends keyof HTMLElementTagNameMap>(
	tag: Tag,
	text: string,
) {
	const el = document.createElement(tag);
	el.textContent = text;
	return el;
}

function list(lines: CostView["summary"]["lines"]) {
	const dl = document.createElement("dl");
	for (const { label, value } of lines) {
		const row = document.createElement("div");
		row.append(element("dt", label), element("dd", value));
		dl.append(row);
	}
	return dl;
}

export function costLines({ summary, options, notes }: CostView) {
	return [
		element("strong", summary.title),
		list(summary.lines),
		...options.map(({ title, total, lines }) => {
			const details = document.createElement("details");
			const heading = document.createElement("summary");
			heading.append(element("span", title), element("b", total));
			details.append(heading, list(lines));
			return details;
		}),
		...notes.map((note) => element("p", note)),
	];
}
