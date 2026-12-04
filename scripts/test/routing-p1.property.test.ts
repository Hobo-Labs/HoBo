import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import fc from "fast-check";
import { main } from "../ci/route-runner.mts";

const NOW = Date.parse("2026-11-13T16:01:00.000Z");
const COMMITTED = readFileSync(
	new URL("../../.hobo/ci.json", import.meta.url),
	"utf8",
);
const WORKFLOW = readFileSync(
	new URL("../../.github/workflows/hobo-ci.yml", import.meta.url),
	"utf8",
);
const ACTION = readFileSync(
	new URL("../../.github/actions/route-runner/action.yml", import.meta.url),
	"utf8",
);
const RUNS = 60;
const ROUTED_RUNS = 40;

const hash = (text: string) => {
	let value = 2166136261;
	for (const char of text)
		value = Math.imul(value ^ char.charCodeAt(0), 16777619);
	return value >>> 0;
};

const idle = (name: string) => ({
	name,
	status: "online",
	busy: false,
	labels: [{ name: "hobo" }, { name: "hobo-trunk" }, { name: "agent37" }],
});

const fleetFetch =
	(seed: number, failJobs: boolean, runners: number): typeof fetch =>
	async (url) => {
		const path = String(url);
		if (path.includes("/git/"))
			return Response.json({ message: "Not Found" }, { status: 404 });
		if (path.includes("/actions/runners"))
			return Response.json({
				total_count: runners,
				runners: Array.from({ length: runners }, (_, index) =>
					idle(`runner-${index}`),
				),
			});
		if (path.includes("/jobs")) {
			if (failJobs && hash(`${seed}${path}`) % 2 === 0)
				return Response.json({ message: "boom" }, { status: 500 });
			return Response.json({
				jobs: [
					{
						run_id: 40 + (hash(path) % 3),
						status: "completed",
						conclusion: "success",
						labels: ["hobo"],
						runner_name: "runner-0",
						created_at: new Date(NOW - 180_000).toISOString(),
						started_at: new Date(NOW - 175_000).toISOString(),
						completed_at: new Date(NOW - 60_000).toISOString(),
					},
				],
			});
		}
		if (path.includes("/actions/runs"))
			return Response.json({
				workflow_runs: [40, 41, 42, 43, 44].map((id) => ({
					id,
					path: ".github/workflows/hobo-ci.yml",
					status: id > 42 ? "in_progress" : "completed",
					conclusion: id > 42 ? null : "success",
					created_at: new Date(NOW - 180_000).toISOString(),
					updated_at: new Date(NOW - 60_000).toISOString(),
				})),
			});
		return Response.json({ message: "Not Found" }, { status: 404 });
	};

let handler: typeof fetch = fleetFetch(0, false, 0);
const server = createServer(async (request, response) => {
	const answer = await handler(`http://api${request.url ?? ""}`);
	response.statusCode = answer.status;
	response.setHeader("content-type", "application/json");
	response.end(await answer.text());
});
let apiUrl = "";
before(async () => {
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => {
	server.close();
});

const decideWith = (route: string, fetchImpl: typeof fetch) => {
	handler = fetchImpl;
	return main(
		["--route", route],
		{
			GITHUB_EVENT_NAME: "workflow_dispatch",
			GITHUB_RUN_ID: "9",
			GITHUB_REPOSITORY: "acme/app",
			GITHUB_TOKEN: "t",
			GITHUB_API_URL: apiUrl,
		},
		{
			routingConfig: COMMITTED,
			fetch: fleetFetch(0, false, 0),
			now: () => NOW,
		},
	);
};

describe("route=boat and read-failure properties", () => {
	it("route=boat decides exactly like route=auto for any fleet and any read failure", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.nat(1000),
				fc.boolean(),
				fc.integer({ min: 0, max: 3 }),
				async (seed, failJobs, runners) => {
					const f = fleetFetch(seed, failJobs, runners);
					const boat = await decideWith("boat", f);
					const auto = await decideWith("auto", f);
					assert.equal(boat.tier, auto.tier);
					assert.equal(boat.runner, auto.runner);
					assert.notEqual(boat.tier, "boat");
				},
			),
			{ numRuns: ROUTED_RUNS },
		);
	});

	it("an unreadable jobs page for any run, finished or unfinished, never aborts routing and is reported", async () => {
		const logged: string[] = [];
		const original = console.log;
		console.log = (...parts: unknown[]) => {
			logged.push(parts.join(" "));
		};
		try {
			await fc.assert(
				fc.asyncProperty(
					fc.nat(1000),
					fc.integer({ min: 0, max: 3 }),
					async (seed, runners) => {
						const decision = await decideWith(
							"auto",
							fleetFetch(seed, true, runners),
						);
						assert.ok(
							["fleet", "github", "agent37", "local", "external"].includes(
								decision.tier,
							),
						);
						assert.doesNotMatch(decision.reason, /queue could not be read/u);
					},
				),
				{ numRuns: ROUTED_RUNS },
			);
		} finally {
			console.log = original;
		}
		assert.ok(
			logged.some((line) =>
				/::warning title=hobo-ci-route-degraded::jobs of run \d+ unreadable/u.test(
					line,
				),
			),
		);
	});

	const conditions = [
		...WORKFLOW.matchAll(/^ {4}if: (?:>-\n((?: {6}[^\n]+\n?)+)|(.+))$/gmu),
	].map((match) => (match[1] ?? match[2] ?? "").replace(/\s+/gu, " ").trim());

	const evaluate = (
		condition: string,
		route: string,
		tier: string,
		seed: number,
	) => {
		const js = condition
			.replace(/^\$\{\{\s*|\s*\}\}$/gu, "")
			.replace(/!cancelled\(\)|always\(\)/gu, "true")
			.replace(/inputs\.route/gu, "R")
			.replace(/inputs\.boat_queue_probe/gu, "false")
			.replace(/needs\.route\.outputs\.tier/gu, "T")
			.replace(/contains\(([^()]*)\)/gu, "C(`$1`)")
			.replace(/[A-Za-z_][\w.-]*(?:\.[\w-]+)+(?![\w(])/gu, (path) =>
				["R", "T"].includes(path) ? path : `V("${path}")`,
			)
			.replace(/==/gu, "===")
			.replace(/!=(?!=)/gu, "!==");
		const V = (path: string) =>
			["success", "failure", "skipped", "true", "false", ""][
				hash(`${seed}${path}`) % 6
			];
		const C = (text: string) => hash(`${seed}${text}`) % 2 === 0;
		return Boolean(
			new Function("R", "T", "V", "C", `return (${js});`)(route, tier, V, C),
		);
	};

	it("no job condition lets route=boat skip a job that route=auto would run", () => {
		const routed = conditions.filter((condition) =>
			condition.includes("inputs.route"),
		);
		assert.ok(routed.length > 0);
		fc.assert(
			fc.property(
				fc.constantFrom(...routed),
				fc.constantFrom("fleet", "github", "agent37", "local", "external"),
				fc.nat(1000),
				(condition, tier, seed) => {
					let auto: boolean;
					try {
						auto = evaluate(condition, "auto", tier, seed);
					} catch {
						return;
					}
					const boat = evaluate(condition, "boat", tier, seed);
					assert.equal(boat, auto, condition);
				},
			),
			{ numRuns: RUNS * 5 },
		);
	});

	it("no job condition requires the Boat tier to run the plan for a boat dispatch", () => {
		assert.doesNotMatch(WORKFLOW, /inputs\.route != 'boat'/u);
		assert.doesNotMatch(
			WORKFLOW,
			/inputs\.route == 'boat' && inputs\.boat_queue_probe && needs\.route\.outputs\.tier == 'boat'/u,
		);
	});

	it("the routing step folds boat into auto before any fallback decision", () => {
		const fold = ACTION.indexOf("route=auto");
		const fallback = ACTION.indexOf("without_a_decision()");
		assert.ok(fold > 0 && fold < fallback);
		assert.doesNotMatch(
			ACTION,
			/Boat was requested but runner routing failed/u,
		);
	});
});
