import { readExecutionEvidence } from "@hobo/core/execution-evidence-schemas";
import { expect, it } from "vitest";
import { evidenceNote } from "./app-listings.js";

const run = {
	url: "https://github.com/hobo-labs/hobo/actions/runs/42",
	revision: "a".repeat(40),
	target: "vercel",
	date: "2026-12-20",
	outcome: "passed",
};

it.each([
	["available", "Live"],
	["credential-required", "Needs your account"],
	["unsupported", "Not supported"],
	["unknown", "Not known"],
])("keeps %s in view beside the last test", (availability, label) => {
	expect(
		evidenceNote(readExecutionEvidence({ mode: "live", availability, run })),
	).toBe(`${label}, last tested on 2026-12-20, revision aaaaaaaaaaaa`);
});
