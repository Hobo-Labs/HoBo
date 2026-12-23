import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";

import { chromium } from "playwright";

import { browserClient, nodOrigin } from "./acceptance-browser.mts";
import {
	defaultLimits,
	type QualifyingRun,
	qualifyAcceptance,
	runAcceptance,
} from "./acceptance-run.ts";

const usage = `Usage:
  node src/acceptance.mts run --deployStarted <ISO time> [--origin <address>] [--replyTimeoutMinutes <minutes>]
  node src/acceptance.mts qualify <runs.json>`;

const windowInstructions = {
	first: "Sign in to the new window as the owner of this installation.",
	second:
		"Try to sign in to the new window as the owner of a different installation.",
};

async function run(args: string[]) {
	const { values } = parseArgs({
		args,
		options: {
			origin: { type: "string", default: "http://127.0.0.1:4312" },
			deployStarted: { type: "string", default: "" },
			replyTimeoutMinutes: {
				type: "string",
				default: String(defaultLimits.replyMs / 60_000),
			},
		},
	});
	const deployStartedAt = Date.parse(values.deployStarted);
	const replyMs = Number(values.replyTimeoutMinutes) * 60_000;
	if (!(deployStartedAt <= Date.now()) || !(replyMs > 0 && replyMs < Infinity))
		throw new TypeError(usage);
	const origin = nodOrigin(values.origin);
	const browser = await chromium.launch({ headless: false });
	try {
		const report = await runAcceptance(
			browserClient(browser, origin, (owner) =>
				console.error(windowInstructions[owner]),
			),
			{
				deployStartedAt,
				limits: { ...defaultLimits, replyMs },
				onStep: (step) => console.error(`Step: ${step}`),
			},
		);
		console.log(JSON.stringify(report, null, "\t"));
		return report.outcome === "passed";
	} finally {
		await browser.close();
	}
}

async function qualify([path, ...rest]: string[]) {
	if (!path || rest.length) throw new TypeError(usage);
	const runs: QualifyingRun[] = JSON.parse(await readFile(path, "utf8"));
	const result = qualifyAcceptance(runs);
	console.log(JSON.stringify(result, null, "\t"));
	return result.accepted;
}

const [command, ...args] = process.argv.slice(2);
if (command !== "run" && command !== "qualify") {
	console.error(usage);
	process.exitCode = 2;
} else {
	const passed = await (command === "run" ? run(args) : qualify(args));
	process.exitCode = passed ? 0 : 1;
}
