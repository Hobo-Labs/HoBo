import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { runFile } from "@hobo/example-try-site/app-catalog.ts";
import { formatAppRun, recordAppRun } from "@hobo/example-try-site/app-run.ts";
import { expect, it } from "vitest";
import { saveAppRun } from "../../../scripts/save-app-run.mts";

const passed = async () => "It worked.";

it("saves a run where the catalog reads it, and replaces the last one", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "app-run-"));
	try {
		await writeFile(path.join(root, "pnpm-workspace.yaml"), "");
		const from = path.join(root, "apps/site");
		await mkdir(from, { recursive: true });
		const run = await recordAppRun(
			{
				mode: "browser",
				target: "browser",
				revision: "a".repeat(40),
				version: `sha256:${"b".repeat(64)}`,
			},
			{
				start: async () => {},
				probe: passed,
				firstUse: passed,
				backup: { notApplicable: "It keeps nothing." },
				restore: { notApplicable: "It keeps nothing." },
				artifacts: async () => [`app.js@sha256:${"c".repeat(64)}`],
				teardown: passed,
			},
			{ now: () => 0, pause: async () => {}, reportFailure: () => {} },
		);
		const expected = path.join(root, runFile("hello-world", "browser"));
		await saveAppRun(from, "hello-world", { ...run, durationMs: 5 });
		expect(await saveAppRun(from, "hello-world", run)).toBe(expected);
		expect(await readFile(expected, "utf8")).toBe(formatAppRun(run));
	} finally {
		await rm(root, { recursive: true });
	}
});
