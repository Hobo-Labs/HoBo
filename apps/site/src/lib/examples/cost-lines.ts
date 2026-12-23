import type { CostView, HostingView } from "./live/hosting-costs.js";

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
			details.dataset.key = title;
			const heading = document.createElement("summary");
			heading.append(element("span", title), element("b", total));
			details.append(heading, list(lines));
			return details;
		}),
		...notes.map((note) => element("p", note)),
	];
}

function section(key: string, title: string, body: readonly Node[]) {
	const details = document.createElement("details");
	details.dataset.key = key;
	details.append(element("summary", title), ...body);
	return details;
}

export function hostingLines({
	recommendation: { summary, model, details, remedies },
	costs,
	notes,
	guide,
}: HostingView) {
	const fixes = document.createElement("ul");
	fixes.append(...remedies.map((remedy) => element("li", remedy)));
	const back = element("button", "Back to the recommendation");
	back.type = "button";
	const compare = section(
		"compare",
		`Compare ${costs.options.length} ${costs.options.length === 1 ? "option" : "options"}`,
		[...costLines(costs), back],
	);
	back.onclick = () => {
		compare.open = false;
		const heading = compare.querySelector("summary");
		heading?.focus({ preventScroll: true });
		heading?.scrollIntoView({ block: "nearest" });
	};
	const link = element("a", guide?.text ?? "");
	if (guide) {
		link.href = guide.href;
		link.target = "_blank";
		link.rel = "noreferrer";
	}
	return [
		list(summary.lines),
		...(remedies.length ? [fixes] : []),
		...(model ? [list([model])] : []),
		...notes.map((note) => element("p", note)),
		...(guide ? [link] : []),
		...(details
			? [section("details", details.title, [list(details.lines)])]
			: []),
		...(costs.options.length ? [compare] : []),
	];
}
