import { type Markup, markup } from "../markup.js";

export interface ConsoleWidget {
	id: string;
	kind: "status" | "count";
	source: string;
	title: string;
}

export interface ConsoleWidgetView {
	headline?: string;
	observedAtMs: number;
	tone?: "ok" | "warn" | "error" | "neutral";
	value?: number;
}

function body(kind: ConsoleWidget["kind"], view: ConsoleWidgetView): Markup {
	switch (kind) {
		case "status":
			return markup`<p data-slot="widget-headline">${view.headline ?? "Unknown"}</p>`;
		case "count":
			return markup`<p data-slot="widget-value">${view.value ?? "–"}</p>`;
	}
}

export function widget(
	{ kind, title }: ConsoleWidget,
	view: ConsoleWidgetView,
): Markup {
	const observed = new Date(view.observedAtMs);
	const time = observed.toLocaleTimeString([], {
		hour: "numeric",
		minute: "2-digit",
	});
	return markup`<article data-slot="widget" data-kind="${kind}" data-tone="${view.tone ?? "neutral"}" style="grid-column:span 1"><h3 data-slot="widget-title">${title}</h3>${body(kind, view)}<time data-slot="widget-freshness" dateTime="${observed.toISOString()}">Updated ${time}</time></article>`;
}
