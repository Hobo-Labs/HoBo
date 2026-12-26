import { type Widget, WidgetFrame, type WidgetView } from "@hobo/ui-widgets";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
	type ConsoleWidget,
	type ConsoleWidgetView,
	widget,
} from "../src/console-pages/widget.js";

const observedAtMs = Date.UTC(2026, 11, 26, 15, 4);
const count = {
	id: "members",
	kind: "count",
	source: "organizations",
	title: "Members",
} as const;
const status = {
	id: "status",
	kind: "status",
	source: "inspect",
	title: `<b>"Ada's" & Bo</b>`,
} as const;

const cases: readonly (readonly [
	string,
	ConsoleWidget & Widget,
	ConsoleWidgetView & WidgetView,
])[] = [
	["a count", count, { observedAtMs, value: 1234 }],
	["a count of nothing", count, { observedAtMs, value: 0 }],
	["a count nobody reported", count, { observedAtMs }],
	["a status", status, { observedAtMs, headline: "<i>Live</i>", tone: "ok" }],
	["a status nobody reported", status, { observedAtMs }],
];

describe("console widgets", () => {
	it.each(cases)("draws %s as the shared widget does", (_, record, view) => {
		const shared = renderToStaticMarkup(
			createElement(WidgetFrame, { widget: record, view }),
		);
		expect(widget(record, view).toString()).toBe(
			shared.replaceAll("&#x27;", "&#39;"),
		);
	});
});
