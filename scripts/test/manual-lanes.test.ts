import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import fc from "fast-check";
import { scheduleSignalFindings } from "../checks/lint-actions.ts";
import type { Http, JsonValue } from "../ci/ci-health.mts";
import { loadLanes } from "../ci/ci-lanes.mts";
import {
	dispatchedLane,
	dispatchedWorkflows,
	isManualOnly,
	laneState,
	MAX_NIGHTLY_PASS_AGE_DAYS,
	MAX_PASS_AGE_DAYS,
	MAX_WEEKLY_PASS_AGE_DAYS,
	type ManualCheck,
	manualChecks,
	manualLanesVerdict,
	type Outcome,
	readManualLanes,
	readWorkflows,
	scheduledChecks,
} from "../ci/manual-lanes.mts";

const NOW = Date.parse("2026-12-22T12:00:00Z");
const DAY_MS = 86_400_000;
const VERIFICATION = ".github/workflows/verification.yml";

function outcome(daysAgo: number, passed: boolean): Outcome {
	const at = new Date(NOW - daysAgo * DAY_MS).toISOString();
	return { passed, at, sha: `sha-${at}`, url: `https://example.test/${at}` };
}

const history = fc
	.uniqueArray(
		fc.record({
			daysAgo: fc.integer({ min: 1, max: 2 * MAX_PASS_AGE_DAYS }),
			passed: fc.boolean(),
		}),
		{ selector: ({ daysAgo }) => daysAgo, maxLength: 8 },
	)
	.map((runs) => runs.map(({ daysAgo, passed }) => outcome(daysAgo, passed)));

describe("the state of a manual-only lane", () => {
	it("is never run exactly when no run reached a verdict", () => {
		fc.assert(
			fc.property(history, (runs) => {
				assert.equal(
					laneState(runs, NOW).kind === "never run",
					runs.length === 0,
				);
			}),
		);
	});

	it("turns red on a newer failure and keeps the last pass it had", () => {
		fc.assert(
			fc.property(history, (runs) => {
				const before = laneState(runs, NOW);
				const failure = outcome(0, false);
				assert.deepEqual(laneState([...runs, failure], NOW), {
					kind: "red",
					failure,
					pass: before.kind === "never run" ? undefined : before.pass,
				});
			}),
		);
	});

	it("passes on a newer pass whatever came before, and goes stale only past the limit", () => {
		fc.assert(
			fc.property(
				history,
				fc.integer({ min: 0, max: 3 * MAX_PASS_AGE_DAYS }),
				(runs, laterDays) => {
					const pass = outcome(0, true);
					assert.deepEqual(
						laneState([pass, ...runs], NOW + laterDays * DAY_MS),
						{
							kind: laterDays > MAX_PASS_AGE_DAYS ? "stale" : "passed",
							pass,
						},
					);
				},
			),
		);
	});
});

describe("which lanes are manual-only and what dispatches them", () => {
	it("excludes a lane with an automatic event or with none", () => {
		assert.equal(isManualOnly({ events: ["workflow_dispatch"] }), true);
		assert.equal(
			isManualOnly({ events: ["pull_request", "workflow_dispatch"] }),
			false,
		);
		assert.equal(isManualOnly({ events: [] }), false);
	});

	it("covers every manual-only lane, every suite and every dispatch-only workflow once", () => {
		const verification = readFileSync(VERIFICATION, "utf8");
		const suites = [...verification.matchAll(/^ {10}- ([\w-]+)$/gmu)].flatMap(
			([, suite]) => suite ?? [],
		);
		assert.ok(suites.length > 0);
		const ids = manualChecks().map(({ id }) => id);
		assert.equal(new Set(ids).size, ids.length);
		const expected = [
			...loadLanes()
				.filter(isManualOnly)
				.map(({ id }) => id),
			...suites,
			"hobo-ci-acceptance.yml",
			"fleet-enrollment.yml",
		];
		assert.deepEqual(
			expected.filter((id) => !ids.includes(id)),
			[],
		);
	});

	it("covers a whole workflow exactly when dispatch is its only event", () => {
		const events = [
			"workflow_dispatch",
			"push",
			"schedule",
			"workflow_call",
			"pull_request",
		];
		fc.assert(
			fc.property(
				fc.subarray(events, { minLength: 1 }),
				fc.boolean(),
				(chosen, blankLines) => {
					const keys = chosen.map((event) =>
						event === "push"
							? "  push:\n    branches: [main]\n"
							: `  ${event}:\n`,
					);
					const text = `name: Any\non:\n${keys.join(blankLines ? "\n" : "")}\npermissions:\n  contents: read\n`;
					assert.deepEqual(
						dispatchedWorkflows({ ".github/workflows/any.yml": text }).map(
							({ id }) => id,
						),
						chosen.join() === "workflow_dispatch" ? ["any.yml"] : [],
					);
				},
			),
		);
	});

	it("refuses a workflow whose events it cannot read", () => {
		assert.throws(
			() =>
				dispatchedWorkflows({
					".github/workflows/any.yml": "on: [workflow_dispatch]\njobs:\n",
				}),
			/must list its events as keys/,
		);
	});

	it("expects no recent pass only of a workflow that cannot start without an answer", () => {
		const dispatchWith = (input: string) =>
			dispatchedWorkflows({
				".github/workflows/any.yml": `on:\n  workflow_dispatch:\n    inputs:\n      optional:\n        required: false\n${input}permissions:\n  contents: read\n`,
			}).map(({ needsRecentPass }) => needsRecentPass);
		assert.deepEqual(dispatchWith(""), [true]);
		assert.deepEqual(dispatchWith("      origin:\n        required: true\n"), [
			false,
		]);
		assert.deepEqual(
			dispatchWith(
				"      origin:\n        required: true\n        default: a\n",
			),
			[true],
		);
	});

	it("refuses a manual-only lane nothing can dispatch", () => {
		const readWorkflow = (path: string) => {
			if (path === VERIFICATION) return readFileSync(VERIFICATION, "utf8");
			return path === "push.yml"
				? "on:\n  push:\njobs:\n  only:\n    name: Only on push\n"
				: undefined;
		};
		for (const from of [
			"push.yml#only",
			"missing.yml#job",
			`${VERIFICATION}#verify`,
		])
			assert.throws(
				() => dispatchedLane({ id: "new-lane", from }, readWorkflow),
				/new-lane runs only on manual dispatch, but no workflow can dispatch it/,
			);
	});
});

describe("which workflows the scheduled signal reports", () => {
	const PATH = ".github/workflows/any.yml";
	const scheduled = (crons: readonly string[], others = "") =>
		`name: Any\non:\n  schedule:\n${crons.map((cron) => `    - cron: "${cron}"\n`).join("")}${others}\npermissions:\n  contents: read\n`;
	const DISPATCH = "  workflow_dispatch:\n";
	const scheduleOf = (text: string) =>
		scheduledChecks({ [PATH]: text })[0]?.schedule;

	it("leaves no scheduled workflow of this repository without one", () => {
		const workflows = new Map(
			Object.entries(readWorkflows()).map(([path, text]) => [
				path.split("/").at(-1) ?? "",
				text,
			]),
		);
		assert.deepEqual(scheduleSignalFindings(workflows), []);
		const coverageOnly = (texts: Readonly<Record<string, string>>) =>
			scheduledChecks(texts).filter(({ id }) => id === "coverage-nightly.yml");
		const unreported = scheduleSignalFindings(workflows, coverageOnly).map(
			(finding) => finding.split(":")[0],
		);
		for (const file of [
			"fuzz-nightly.yml",
			"native-supervisor.yml",
			"release-hobo.yml",
			"stage-gate-s0.yml",
		])
			assert.ok(unreported.includes(file), file);
		assert.ok(!unreported.includes("coverage-nightly.yml"));
	});

	it("refuses a schedule the monitor cannot read", () => {
		const flow = "on: { schedule: [{ cron: '1 2 * * *' }] }\njobs: {}\n";
		const spread =
			"on:\n  schedule:\n    -\n      cron: '1 2 * * *'\njobs: {}\n";
		for (const [text, reason] of [
			[flow, /list its events as keys/u],
			[spread, /list its times as/u],
			[scheduled(["1 2 1 * *"]), /daily and weekly schedules only/u],
			[scheduled(["1 2 * 6 *"]), /daily and weekly schedules only/u],
		] as const) {
			const [finding = ""] = scheduleSignalFindings(
				new Map([["any.yml", text]]),
			);
			assert.match(finding, /^any\.yml: runs on a schedule, but no CI health/u);
			assert.match(finding, reason);
		}
		assert.deepEqual(
			scheduleSignalFindings(new Map([["any.yml", scheduled(["1 2 * * *"])]])),
			[],
		);
	});

	it("allows a weekly schedule longer than a daily one, and takes the shortest of several", () => {
		const limit = (...crons: readonly string[]) =>
			scheduleOf(scheduled(crons))?.maxPassAgeDays;
		assert.equal(limit("1 2 * * *"), MAX_NIGHTLY_PASS_AGE_DAYS);
		assert.equal(limit("*/5 * * * *"), MAX_NIGHTLY_PASS_AGE_DAYS);
		assert.equal(limit("1 2 * * 1"), MAX_WEEKLY_PASS_AGE_DAYS);
		assert.equal(limit("1 2 * * 1", "1 2 * * *"), MAX_NIGHTLY_PASS_AGE_DAYS);
	});

	it("counts a dispatched run only when it can do nothing a scheduled one does not", async () => {
		const inputs = "    inputs:\n      dry-run:\n        default: true\n";
		for (const [others, expected] of [
			[DISPATCH, "passed"],
			["", "red"],
			[`${DISPATCH}${inputs}`, "red"],
			[`  push:\n    branches: [main]\n${DISPATCH}`, "red"],
		] as const) {
			const checks = scheduledChecks({
				[PATH]: scheduled(["1 2 * * *"], others),
			});
			const run = (daysAgo: number, conclusion: string) => ({
				id: daysAgo,
				conclusion,
				head_sha: "a".repeat(40),
				updated_at: outcome(daysAgo, true).at,
				html_url: `https://example.test/${daysAgo}`,
			});
			const http: Http = {
				token: "",
				requests: () => 0,
				allowance: () => undefined,
				raw: () => Promise.reject(new Error("unused")),
				github: (path) =>
					Promise.resolve({
						workflow_runs: [
							...(path.includes("event=schedule") ? [] : [run(0, "success")]),
							run(1, "failure"),
							run(2, "success"),
						],
					}),
			};
			const read = await readManualLanes(http, "o/r", checks, NOW);
			assert.deepEqual(
				read.map(({ state }) => state.kind),
				[expected],
			);
			if (expected === "red")
				assert.match(
					manualLanesVerdict(read, NOW, "scheduled").evidence[0] ?? "",
					/Only a scheduled run that passes clears it$/u,
				);
		}
	});
});

describe("reading and reporting run history", () => {
	const suite = (id: string): ManualCheck => ({
		id,
		workflow: VERIFICATION,
		job: `Verify ${id}`,
		runTitle: `Verify ${id}`,
		needsRecentPass: true,
	});
	const lanes = ["passes", "broke", "aged", "unseen"].map(suite);
	const runs: readonly (readonly [string, number, string])[] = [
		["passes", 1, "cancelled"],
		["broke", 2, "failure"],
		["passes", 3, "success"],
		["broke", 4, "success"],
		["aged", MAX_PASS_AGE_DAYS + 1, "success"],
		["unseen", 5, "skipped"],
	];
	const answers = (path: string): JsonValue => {
		if (path.includes("/verification.yml/runs?event="))
			return { workflow_runs: [] };
		const id = /\/runs\/(\d+)\/jobs/u.exec(path)?.[1];
		if (id === undefined)
			return {
				workflow_runs: runs.map(([name, daysAgo, conclusion], index) => ({
					id: index,
					display_title: `Verify ${name}`,
					head_sha: `${daysAgo}`.repeat(8),
					conclusion,
					updated_at: outcome(daysAgo, true).at,
					html_url: `https://example.test/run/${index}`,
				})),
			};
		const [name, daysAgo, conclusion] = runs[Number(id)] ?? ["", 0, ""];
		return {
			jobs: [
				{
					id: 1,
					name: `Verify ${name}`,
					conclusion,
					completed_at: outcome(daysAgo, true).at,
					html_url: `https://example.test/${id}`,
				},
			],
		};
	};
	const http: Http = {
		token: "",
		requests: () => 0,
		allowance: () => undefined,
		raw: () => Promise.reject(new Error("unused")),
		github: (path) => Promise.resolve(answers(path)),
	};

	it("tells passed, red, stale and never run apart and names each one", async () => {
		const read = await readManualLanes(http, "o/r", lanes, NOW);
		assert.deepEqual(
			read.map(({ state }) => state.kind),
			["passed", "red", "stale", "never run"],
		);
		const verdict = manualLanesVerdict(read, NOW);
		assert.equal(verdict.state, "breach");
		assert.equal(
			verdict.summary,
			"manual-only checks: 1 red (broke); 1 stale (aged); 1 never run (unseen)",
		);
		assert.match(
			verdict.evidence[0] ?? "",
			/^`passes`: last passed on commit 33333333, 3\.0 days ago \(\S+\)$/u,
		);
		assert.match(
			verdict.evidence[1] ?? "",
			/red on commit 22222222, 2\.0 days ago .*last passed on commit 44444444, 4\.0 days ago/u,
		);
		assert.match(
			verdict.evidence[3] ?? "",
			/never run on main\. Run it: `gh workflow run verification\.yml --ref main -f verification=unseen`/u,
		);
		assert.equal(manualLanesVerdict(read.slice(0, 1), NOW).state, "clear");
	});

	it("reads a whole workflow from its newest run that reached a verdict", async () => {
		const workflow: ManualCheck = {
			id: "acceptance.yml",
			workflow: ".github/workflows/acceptance.yml",
			job: undefined,
			runTitle: undefined,
			needsRecentPass: true,
		};
		const [read] = await readManualLanes(http, "o/r", [workflow], NOW);
		assert.deepEqual(read?.state, {
			kind: "red",
			failure: {
				passed: false,
				sha: "22222222",
				at: outcome(2, true).at,
				url: "https://example.test/run/1",
			},
			pass: {
				passed: true,
				sha: "33333333",
				at: outcome(3, true).at,
				url: "https://example.test/run/2",
			},
		});
	});

	it("raises an operation only for a failure", () => {
		fc.assert(
			fc.property(history, fc.boolean(), (runs, needsRecentPass) => {
				const lane = { ...suite("operation"), needsRecentPass };
				const state = laneState(runs, NOW);
				assert.equal(
					manualLanesVerdict([{ lane, state }], NOW).state === "breach",
					needsRecentPass ? state.kind !== "passed" : state.kind === "red",
				);
			}),
		);
	});
});
