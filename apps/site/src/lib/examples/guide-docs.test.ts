import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { poolRules } from "./live/pool.js";
import { appNames } from "./live/types.js";

const read = (path: string) =>
	readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
const guides = {
	index: read("src/pages/guide/index.md"),
	start: read("src/pages/guide/getting-started.md"),
};
const deviceOnly = poolRules.find(({ id }) => id === "private")?.title;

const withoutTaskLabels = (guide: string) =>
	guide
		.split(/^## /mu)
		.slice(1)
		.filter((section) => !section.startsWith("Where to next"))
		.filter((section) =>
			["You need", "Expect", "If it fails", "Next"].some(
				(label) => !section.includes(`- **${label}:**`),
			),
		)
		.map((section) => section.split("\n", 1)[0]);

describe("getting-started guides", () => {
	it.each(Object.entries(guides))(
		"%s gives every task a prerequisite, result, failure and next action",
		(_name, guide) => expect(withoutTaskLabels(guide)).toEqual([]),
	);

	it("reports a task that omits its failure step", () => {
		expect(
			withoutTaskLabels("## Pause\n- **You need:** a\n- **Expect:** b\n"),
		).toEqual(["Pause"]);
	});

	it.each([
		["index", guides.index],
		["start", guides.start],
		["agent briefing", read("public/llms.txt")],
	])("%s names the browser trial’s current controls", (_name, text) => {
		expect(text).toContain(appNames.hello);
		expect(text).toContain(deviceOnly);
	});
});
