import { type Widget, WidgetFrame, type WidgetView } from "@hobo/ui-widgets";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Markup } from "../markup.js";

export function widget(record: Widget, view: WidgetView): Markup {
	return Markup.trusted(
		renderToStaticMarkup(createElement(WidgetFrame, { widget: record, view })),
	);
}
