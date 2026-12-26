import type { LiveRun } from "@hobo/core/execution-evidence";
import { describe, expect, it } from "vitest";
import {
	describeExecution,
	providerExecution,
	targetExecution,
} from "./execution.js";
import { testWindow } from "./test-window.js";

const run = {
	url: "https://github.com/hobo-labs/hobo/actions/runs/42",
	revision: "a".repeat(40),
	target: "netlify",
	date: "2026-12-01",
	outcome: "passed",
} as const satisfies LiveRun;
const nowMs = Date.parse("2026-12-26T00:00:00Z");
const label = (
	...[target, availability, runs]: Parameters<typeof targetExecution>
) => describeExecution(targetExecution(target, availability, runs), nowMs);

describe("target execution labels", () => {
	it.each([
		["browser", "available", "Runs in this browser"],
		["browser", "unsupported", "Not supported"],
		["vercel", "credential-required", "Needs your account"],
		["netlify", "available", "Live, not verified"],
		["netlify", "unknown", "Not known"],
	] as const)("labels %s when %s as %s", (target, availability, expected) => {
		expect(label(target, availability)).toMatchObject({
			label: expected,
			runUrl: undefined,
		});
	});

	it.each([
		[{ local: false, ready: false }, "Needs your account"],
		[{ local: false, ready: true }, "Live, not verified"],
		[{ local: true, ready: false }, "Runs on this computer"],
	])("labels a model provider with %o as %s", (state, expected) => {
		expect(
			describeExecution(providerExecution("openai", state), nowMs).label,
		).toBe(expected);
	});

	it("links a verified label to its run, revision, target and date", () => {
		expect(label("netlify", "available", { netlify: run })).toEqual({
			label: "Live, verified",
			detail: "Passed on netlify, 2026-12-01, revision aaaaaaaaaaaa.",
			runUrl: run.url,
		});
	});

	it.each([
		["expired", { ...run, date: "2026-11-26" }, "Live, last check expired"],
		["incomplete", { ...run, revision: "" }, "Not known"],
	])(
		"drops the badge and the link when the run is %s",
		(_, stale, expected) => {
			expect(label("netlify", "available", { netlify: stale })).toMatchObject({
				label: expected,
				runUrl: undefined,
			});
		},
	);

	it("keeps one 30-day window for every dated test on the site", () => {
		expect(testWindow("2026-11-27", nowMs)).toBe(true);
		expect(testWindow("2026-11-26", nowMs)).toBe(false);
	});
});
