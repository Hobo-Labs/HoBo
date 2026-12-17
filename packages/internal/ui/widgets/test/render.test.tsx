// @vitest-environment jsdom
import { Renderer } from "@openuidev/react-lang";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { createWidgetLibrary, parseWidgetView } from "../src/index.js";

afterEach(cleanup);

it("renders a composed dashboard from the views the app supplies, as text", () => {
	const views = new Map([
		[
			"incidents",
			parseWidgetView({
				observedAtMs: 0,
				tone: "error",
				items: [{ label: "<b>checkout</b> 5xx", tone: "error" }],
			}),
		],
	]);
	const library = createWidgetLibrary(() => views);
	render(
		<Renderer
			library={library}
			response={`root = Dashboard("Release health", [incidents, health])
incidents = Widget("incidents", "table", "monitoring-incidents", "Open incidents", 2)
health = Widget("health", "status", "monitoring-health", "Service health")`}
		/>,
	);
	expect(screen.getByRole("heading", { name: "Release health" })).toBeTruthy();
	expect(screen.getByText("<b>checkout</b> 5xx")).toBeTruthy();
	expect(screen.getByText("Waiting for monitoring-health")).toBeTruthy();
});
