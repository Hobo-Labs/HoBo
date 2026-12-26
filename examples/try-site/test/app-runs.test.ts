import { LIVE_RUN_WINDOW_MS, runStatus } from "@hobo/core/execution-evidence";
import { describe, expect, it } from "vitest";

import { AppCatalogError, buildAppCatalog, runFile } from "../app-catalog.js";
import hello from "../listings/hello-world.json" with { type: "json" };

const [browser, cloudflare] = hello.targets;
if (!browser || !cloudflare) throw new Error("hello-world lost a target");

const source = ["examples/try-site/apps/hello-world/app.ts"];
const listing = {
	...hello,
	targets: [
		{ ...browser, source },
		{ ...cloudflare, source },
	],
};
const digest = (character: string) => `sha256:${character.repeat(64)}`;
const passed = (result: string) => ({
	verdict: "passed",
	result,
	durationMs: 12,
});
const steps = {
	probe: passed("GET /health returned 200."),
	firstUse: passed("The greeting included the typed name."),
	backup: { verdict: "not-applicable", reason: "The app stores nothing." },
	restore: { verdict: "not-applicable", reason: "The app stores nothing." },
	teardown: passed("The tab closed."),
};

type Changes = {
	readonly listing?: object;
	readonly run?: object | undefined;
	readonly file?: string;
	readonly text?: string;
	readonly digestSource?: () => Promise<string | undefined>;
};

const catalog = ({
	listing: changed = listing,
	run,
	file = runFile("hello-world", "browser"),
	text = JSON.stringify(run),
	digestSource = async () => "1".repeat(64),
}: Changes = {}) =>
	buildAppCatalog(
		[{ file: "hello.json", text: JSON.stringify(changed) }],
		async () => "## Try an app in your browser\n",
		{ runs: text === undefined ? [] : [{ file, text }], digestSource },
	);

const listed = await catalog();
const version = listed.apps[0]?.targets[0]?.version;
const run = {
	mode: "browser",
	revision: "a".repeat(40),
	version,
	target: "browser",
	date: "2026-12-26",
	durationMs: 900,
	artifacts: [`hello-world@${digest("b")}`],
	resources: {
		scope: "Every process of the test browser",
		samples: 4,
		memoryMb: { min: 200, spread: 40 },
		cpuPercent: { min: 0, spread: 90 },
	},
	steps,
};
const liveRun = {
	...run,
	mode: "live",
	target: "cloudflare",
	url: "https://example.com/run",
};
const liveFile = runFile("hello-world", "cloudflare");
const testedAt = Date.parse(run.date);

async function statusOf(changes: Changes, index = 0, nowMs = testedAt) {
	const { apps } = await catalog(changes);
	const target = apps[0]?.targets[index];
	if (!target?.version) throw new Error("The target has no version");
	return runStatus(
		target.run,
		{
			mode: target.evidence.mode,
			target: target.id,
			version: target.version,
		},
		nowMs,
	);
}

const failure = (changes: Changes): Promise<string> =>
	catalog(changes).then(
		() => "accepted",
		(error) => {
			if (!(error instanceof AppCatalogError)) throw error;
			return error.message;
		},
	);

describe("recorded runs in the app catalog", () => {
	it.each<[string, object | undefined, string]>([
		["a green run", run, "passed"],
		["no run", undefined, "never-run"],
		[
			"a failed first use",
			{
				...run,
				steps: {
					...steps,
					firstUse: { verdict: "failed", reason: "No greeting appeared." },
				},
			},
			"failed",
		],
		[
			"a skipped first use",
			{
				...run,
				steps: {
					...steps,
					firstUse: { verdict: "never-run", reason: "Only the server ran." },
				},
			},
			"unverified",
		],
		["another version", { ...run, version: digest("c") }, "other-version"],
	])("reports %s", async (_, recorded, expected) => {
		expect(await statusOf({ run: recorded })).toBe(expected);
	});

	it("expires a green run after the freshness window", async () => {
		const day = 24 * 60 * 60 * 1000;
		expect(
			await statusOf({ run }, 0, testedAt + LIVE_RUN_WINDOW_MS + 2 * day),
		).toBe("stale");
	});

	it("drops a green run when the app's source changes", async () => {
		expect(
			await statusOf({ run, digestSource: async () => "2".repeat(64) }),
		).toBe("other-version");
	});

	it("never lends a run to the other targets", async () => {
		expect(await statusOf({ run }, 1)).toBe("never-run");
	});

	it("gives a target live evidence only from a complete live run", async () => {
		const evidence = async (recorded: Changes["run"]) =>
			(await catalog({ run: recorded, file: liveFile })).apps[0]?.targets[1]
				?.evidence;
		expect(await evidence(liveRun)).toMatchObject({
			mode: "live",
			run: { target: "cloudflare", url: liveRun.url, outcome: "passed" },
		});
		for (const step of ["probe", "firstUse", "teardown"])
			expect(
				await evidence({
					...liveRun,
					steps: {
						...steps,
						[step]: { verdict: "never-run", reason: "Not part of this run." },
					},
				}),
			).not.toHaveProperty("run");
		expect(
			await evidence({ ...liveRun, version: digest("c") }),
		).not.toHaveProperty("run");
	});

	it("generates the same bytes twice", async () => {
		expect(JSON.stringify(await catalog({ run }))).toBe(
			JSON.stringify(await catalog({ run })),
		);
	});

	it.each<[string, Changes, string]>([
		[
			"an image without a digest",
			{ run: { ...run, artifacts: ["ghcr.io/hobo-labs/nod:latest"] } },
			"/artifacts/0 needs a resolved digest",
		],
		[
			"HTML in a result",
			{
				run: {
					...run,
					steps: { ...steps, probe: passed("<img src=x onerror=alert(1)>") },
				},
			},
			"/steps/probe",
		],
		[
			"a field that isn't public",
			{ run: { ...run, log: "stdout" } },
			"must NOT have additional properties",
		],
		[
			"a run on another target",
			{ run: { ...run, target: "cloudflare" } },
			"/target ran on another target than browser",
		],
		[
			"a local run on a live target",
			{ run: { ...run, target: "cloudflare", mode: "local" }, file: liveFile },
			"/mode is local, but hello.json lists this target as live",
		],
		[
			"a live run without its link",
			{ run: { ...liveRun, url: undefined }, file: liveFile },
			"must have required property 'url'",
		],
		[
			"a run for an app that isn't listed",
			{ run, file: runFile("gone", "browser") },
			"test-runs/gone.browser.json# names no app and target",
		],
		[
			"a run on a target without a source list",
			{
				run,
				listing: { ...listing, targets: [{ ...browser, source: undefined }] },
			},
			"needs a source list on this target in hello.json",
		],
		[
			"a source path that doesn't exist",
			{ digestSource: async () => undefined },
			"/targets/0/source/0 names no file in the repository",
		],
		[
			"a run written into the listing",
			{
				listing: {
					...listing,
					targets: [
						{
							...cloudflare,
							evidence: {
								mode: "live",
								availability: "available",
								run: {
									url: liveRun.url,
									revision: run.revision,
									target: "cloudflare",
									date: run.date,
									outcome: "passed",
								},
							},
						},
					],
				},
			},
			"/targets/0/evidence/run comes from a recorded run",
		],
		["broken JSON", { text: "{,}" }, "# is not valid JSON"],
	])("refuses %s", async (_, changes, message) => {
		expect(await failure(changes)).toContain(message);
	});

	it("refuses a secret without repeating it", async () => {
		const secret = `ghp_${"a1B2".repeat(9)}`;
		const message = await failure({
			run: { ...run, steps: { ...steps, probe: passed(secret) } },
		});
		expect(message).toContain("/steps/probe/result looks like a credential");
		expect(message).not.toContain(secret);
	});
});
