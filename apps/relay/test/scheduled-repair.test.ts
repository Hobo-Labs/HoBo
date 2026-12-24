import { readFile } from "node:fs/promises";
import { createGithubAppManifest } from "@hobo/ci-gh-actions";
import { describe, expect, it, vi } from "vitest";
import { parseRelayQueueMessage } from "../src/relay-queue.js";
import { createScheduledRepairHandler } from "../src/scheduled-repair.js";
import {
	createStrandedSweep,
	REQUIRED_ACCESS,
	STRANDED_SWEEP_FULL_LOOK_WINDOWS,
	STRANDED_SWEEP_WINDOW_SECONDS,
	STRANDED_SWEEP_WINDOWS_AHEAD,
	type StrandedSweepLogLine,
} from "../src/stranded-sweep.js";
import { openStatelessRelay, REPOSITORY } from "./stateless-harness.js";

const secret = "secret-for-our-cron-needs-32-bytes";
const request = (authorization?: string, method = "GET") =>
	new Request("https://relay.example/internal/tick", {
		method,
		headers: authorization ? { authorization } : {},
	});

describe("scheduled repair", () => {
	it("schedules repair on the private queue and never on a public route", async () => {
		const config = JSON.parse(
			await readFile(new URL("../vercel.json", import.meta.url), "utf8"),
		);
		// A cron or a path schedule would call a public URL; the queue consumer
		// is private, so a topic target needs no shared secret.
		expect(config.crons).toBeUndefined();
		expect(config.schedules).toEqual({
			"hobo-ci-repair": { schedule: "*/15 * * * *", topic: "hobo-ci" },
		});
		const consumer = config.functions["api/queue.ts"].experimentalTriggers;
		expect(consumer).toEqual([{ type: "queue/v2beta", topic: "hobo-ci" }]);
	});
	it("accepts the scheduler's run message and tells it from the relay's own", () => {
		// The shape Vercel publishes for a static schedule with a topic target.
		const run = parseRelayQueueMessage({
			scheduleId: "sch_example",
			executionId: "schx_example",
			name: "hobo-ci-repair",
			namespace: "default",
			scheduledAt: "2026-11-10T05:00:00.000Z",
			expression: "*/15 * * * *",
			source: "static",
		});
		expect(run).toEqual({
			kind: "repair",
			source: "static",
			platformSchedule: true,
		});
		expect(
			parseRelayQueueMessage({ source: "static", name: "hobo-ci-repair" }),
		).toMatchObject({ platformSchedule: false });
		// A schedule under any other name is not repair.
		expect(() =>
			parseRelayQueueMessage({
				scheduleId: "sch_other",
				name: "other",
				source: "static",
			}),
		).toThrow();
	});
	it("requires a sufficiently strong secret and rejects unauthorized requests", async () => {
		const enqueue = vi.fn(async () => {});
		expect(() =>
			createScheduledRepairHandler({ secret: "short", enqueue }),
		).toThrow();
		const handler = createScheduledRepairHandler({ secret, enqueue });
		for (const bad of [
			request(),
			request("Bearer wrong"),
			request(`Bearer ${secret}`, "POST"),
		])
			expect((await handler(bad)).status).toBe(403);
		expect(enqueue).not.toHaveBeenCalled();
	});
	it("enqueues authenticated repair and reports queue failure for later retry", async () => {
		const enqueue = vi
			.fn()
			.mockResolvedValueOnce(undefined)
			.mockRejectedValueOnce(new Error("unavailable"));
		const handler = createScheduledRepairHandler({ secret, enqueue });
		expect((await handler(request(`Bearer ${secret}`))).status).toBe(204);
		expect((await handler(request(`Bearer ${secret}`))).status).toBe(503);
		expect(enqueue).toHaveBeenCalledTimes(2);
	});
});

const MINUTE = 60_000;
const POLICY = {
	runnerRouting: {
		labels: {
			fleet: "hobo",
			trunk: "hobo-trunk",
			local: "hobo-local-host",
			github: "ubuntu-24.04",
		},
		externalPools: [{ labels: ["hobo-arc"] }],
	},
};

type Policy = Partial<typeof POLICY> &
	Readonly<{ defaultEnvironment?: string }>;

function strandedGithub(policy: Policy | "missing" = POLICY) {
	const run = {
		id: 11,
		attempt: 1,
		status: "queued",
		conclusion: "",
		createdAtMs: Date.now() - 6 * MINUTE,
		endedAtMs: 0,
		cancelledBy: "",
	};
	const posts: string[] = [];
	const refusals: number[] = [];
	const permissions = {
		actions: "write",
		checks: "read",
		contents: "write",
	};
	const iso = (ms: number) => new Date(ms).toISOString();
	const view = () => ({
		id: run.id,
		path: ".github/workflows/hobo-ci.yml",
		event: "push",
		head_branch: "main",
		run_attempt: run.attempt,
		status: run.status,
		conclusion: run.conclusion || null,
		created_at: iso(run.createdAtMs),
		run_started_at: iso(run.createdAtMs),
		updated_at: iso(run.endedAtMs || run.createdAtMs),
	});
	const clock = { nowMs: () => Date.now() };
	const cancel = (by: string) => {
		run.status = "completed";
		run.conclusion = "cancelled";
		run.cancelledBy = by;
		run.endedAtMs = clock.nowMs();
	};
	const githubFor = async (request: Request) => {
		const { pathname, searchParams } = new URL(request.url);
		if (pathname === "/app/installations/10")
			return Response.json({ app_slug: "test-relay", permissions });
		if (pathname === "/app/installations/10/access_tokens")
			return Response.json(
				{ token: "ghs_test", expires_at: iso(clock.nowMs() + 60 * MINUTE) },
				{ status: 201 },
			);
		const path = pathname.replace(`/repos/${REPOSITORY}`, "");
		if (path === pathname) return undefined;
		if (request.method === "POST") {
			posts.push(path);
			if (path.endsWith("/cancel")) cancel("test-relay[bot]");
			if (path.endsWith("/rerun")) {
				const status = refusals.shift();
				if (status !== undefined) return new Response(null, { status });
				run.attempt += 1;
				run.status = "queued";
				run.conclusion = "";
				run.createdAtMs = clock.nowMs();
			}
			return new Response(null, { status: 201 });
		}
		if (path === "/contents/.hobo/ci.json")
			return policy !== "missing"
				? Response.json({
						content: Buffer.from(JSON.stringify(policy)).toString("base64"),
					})
				: new Response(null, { status: 404 });
		if (path === "/actions/runs/11") return Response.json(view());
		if (path === "/actions/runs/11/jobs")
			return Response.json({
				jobs: [
					{
						id: 1100,
						run_id: 11,
						labels: ["hobo-arc"],
						runner_name: "",
						status: run.status,
						conclusion: run.conclusion || null,
						created_at: iso(run.createdAtMs),
						completed_at: run.conclusion ? iso(run.endedAtMs) : null,
					},
				],
			});
		if (path === "/check-runs/1100/annotations")
			return Response.json([
				{ message: `The run was canceled by @${run.cancelledBy}.` },
			]);
		if (path.startsWith("/actions/")) {
			const status = searchParams.get("status");
			const event = searchParams.get("event");
			const listed =
				(!status || status === run.status || status === run.conclusion) &&
				(!event || event === "push");
			return Response.json({ workflow_runs: listed ? [view()] : [] });
		}
		return undefined;
	};
	return { run, posts, refusals, permissions, clock, cancel, githubFor };
}

const tick = {
	kind: "repair",
	source: "static",
	platformSchedule: true,
} as const;

async function openSweepingRelay(
	github: ReturnType<typeof strandedGithub>,
	environment: "production" | "development" = "production",
) {
	const relay = await openStatelessRelay({
		environment,
		githubFor: github.githubFor,
	});
	github.clock.nowMs = relay.clock.nowMs;
	github.run.createdAtMs = relay.clock.nowMs() - 6 * MINUTE;
	return relay;
}
const sweepKeys = (h: Awaited<ReturnType<typeof openStatelessRelay>>) =>
	h.queued
		.filter((entry) => entry.key?.startsWith("stranded-sweep:"))
		.sort((left, right) => left.dueMs - right.dueMs);
const sweepLines = (h: Awaited<ReturnType<typeof openStatelessRelay>>) =>
	h.lines.filter((line) => line.event === "hobo_ci_stranded_sweep");

describe("the relay's own sweep for stranded runs", () => {
	it("is queued by each production tick at most five minutes apart until past the next late tick, each window once", async () => {
		const h = await openSweepingRelay(strandedGithub());
		await h.relay.run(tick);
		const first = sweepKeys(h);
		expect(first).toHaveLength(STRANDED_SWEEP_WINDOWS_AHEAD + 1);
		expect(STRANDED_SWEEP_WINDOW_SECONDS).toBeLessThanOrEqual(5 * 60);
		let previous = h.clock.nowMs();
		for (const { dueMs } of first) {
			expect(dueMs - previous).toBeLessThanOrEqual(
				STRANDED_SWEEP_WINDOW_SECONDS * 1000,
			);
			previous = dueMs;
		}
		expect(previous - h.clock.nowMs()).toBeGreaterThan(28 * MINUTE);
		await h.relay.run(tick);
		expect(sweepKeys(h)).toHaveLength(first.length);
	});

	it("cancels and re-runs a stranded run within ten minutes with no GitHub Actions job", async () => {
		const github = strandedGithub();
		const h = await openSweepingRelay(github);
		github.run.createdAtMs = h.clock.nowMs();
		await h.relay.run(tick);
		const stranded = h.clock.nowMs();
		while (github.run.attempt === 1 && h.clock.nowMs() - stranded < 20 * MINUTE)
			await h.after(MINUTE);
		expect(github.posts).toEqual([
			"/actions/runs/11/cancel",
			"/actions/runs/11/rerun",
		]);
		expect(h.clock.nowMs() - stranded).toBeLessThanOrEqual(10 * MINUTE);
		expect(sweepLines(h).at(-1)).toEqual({
			event: "hobo_ci_stranded_sweep",
			repositoryId: 101,
			unfinished: 1,
			stranded: 1,
			rerouted: 1,
			failed: 0,
			warnings: 0,
			outcomes: { "no-pickup:rerouted": 1 },
		});
		expect(h.failures).toEqual([]);
	});

	it("re-runs in the next window a run whose re-run GitHub refused", async () => {
		const github = strandedGithub();
		github.refusals.push(502);
		const h = await openSweepingRelay(github);
		await h.relay.run({ kind: "stranded-sweep" });
		expect(github.run.conclusion).toBe("cancelled");
		await h.relay.run({ kind: "stranded-sweep" });
		expect(github.run.attempt).toBe(2);
		expect(sweepLines(h).map((line) => line.outcomes)).toEqual([
			{ "no-pickup:rerun-answered-502": 1 },
			{ "interrupted:rerouted": 1 },
		]);
	});

	it("re-runs its own cancelled run hours later, within one hour of sweeps", async () => {
		const github = strandedGithub();
		github.refusals.push(502);
		const h = await openSweepingRelay(github);
		await h.relay.run({ kind: "stranded-sweep" });
		h.clock.advance(5 * 60 * MINUTE);
		for (
			let window = 0;
			window < STRANDED_SWEEP_FULL_LOOK_WINDOWS && github.run.attempt === 1;
			window += 1
		) {
			await h.relay.run({ kind: "stranded-sweep" });
			h.clock.advance(STRANDED_SWEEP_WINDOW_SECONDS * 1000);
		}
		expect(github.run.attempt).toBe(2);
	});

	it("needs no permission the App manifest does not request", () => {
		const origin = "https://relay.example.test";
		const { defaultPermissions } = createGithubAppManifest({
			name: "HoBo CI",
			relayUrl: origin,
			manifestCallbackUrl: `${origin}/ci/app-bootstrap/callback`,
			installationCallbackUrl: `${origin}/ci/app-registration/install-callback`,
		});
		const requested = new Map(Object.entries(defaultPermissions));
		expect(REQUIRED_ACCESS.map(([name]) => name)).toEqual([
			"actions",
			"checks",
			"contents",
		]);
		expect(
			REQUIRED_ACCESS.filter(
				([name, levels]) => !levels.includes(requested.get(name) ?? ""),
			),
		).toEqual([]);
	});

	it("cancels nothing when the App could not take the run up again", async () => {
		const github = strandedGithub();
		github.permissions.checks = "none";
		const h = await openSweepingRelay(github);
		await h.relay.run({ kind: "stranded-sweep" });
		expect(github.posts).toEqual([]);
		expect(h.lines).toContainEqual({
			event: "hobo_ci_stranded_sweep_not_permitted",
			repositoryId: 101,
			missing: ["checks"],
		});
	});

	it("shares its time: a slow repository defers the rest, which the next window starts with", async () => {
		let nowMs = 0;
		const asked: number[] = [];
		const lines: StrandedSweepLogLine[] = [];
		const failures: number[] = [];
		const sweep = createStrandedSweep({
			repositories: async () =>
				[1, 2, 3].map((id) => ({
					repository: `Org/Repo-${id}`,
					repositoryId: id,
					installationId: id,
				})),
			installationToken: async () => "ghs_test",
			appRequest: async (path) => {
				asked.push(Number(path.split("/").at(-1)));
				nowMs += 3 * MINUTE;
				return new Response(null, { status: 502 });
			},
			fetch,
			now: () => nowMs,
			sleep: async () => {},
			log: (line) => lines.push(line),
			failed: (repositoryId) => failures.push(repositoryId),
		});
		await sweep();
		expect(asked).toEqual([1, 2]);
		expect(failures).toEqual([1, 2]);
		expect(lines).toEqual([
			{ event: "hobo_ci_stranded_sweep_deferred", repositories: 1 },
		]);
		nowMs = 2 * STRANDED_SWEEP_WINDOW_SECONDS * 1000;
		await sweep();
		expect(asked.slice(2)).toEqual([3, 1]);
	});

	it("starts no request once its time is up, however many reads are left", async () => {
		let nowMs = 0;
		let requests = 0;
		let slept = 0;
		await createStrandedSweep({
			repositories: async () => [
				{ repository: REPOSITORY, repositoryId: 101, installationId: 10 },
			],
			installationToken: async () => "ghs_test",
			appRequest: async () =>
				Response.json({
					app_slug: "test-relay",
					permissions: { actions: "write", checks: "read", contents: "read" },
				}),
			fetch: async (input) => {
				requests += 1;
				nowMs += 2 * MINUTE;
				return String(input).endsWith("/contents/.hobo/ci.json")
					? Response.json({
							content: Buffer.from(JSON.stringify(POLICY)).toString("base64"),
						})
					: Response.json({ workflow_runs: [] });
			},
			now: () => nowMs,
			sleep: async (seconds) => {
				slept += seconds;
			},
			log: () => {},
			failed: () => {},
		})();
		expect(requests).toBe(3);
		expect(slept).toBe(0);
	});

	it("leaves a run a person cancelled", async () => {
		const github = strandedGithub();
		const h = await openSweepingRelay(github);
		github.cancel("octocat");
		await h.relay.run({ kind: "stranded-sweep" });
		expect(github.posts).toEqual([]);
	});

	it("never runs outside production or for a repository without a routing policy", async () => {
		const preview = strandedGithub();
		const h = await openSweepingRelay(preview, "development");
		await h.relay.run({ ...tick, platformSchedule: false });
		await h.relay.run({ kind: "stranded-sweep" });
		expect(sweepKeys(h)).toEqual([]);
		expect(preview.posts).toEqual([]);
		for (const policy of ["missing" as const, { defaultEnvironment: "ci" }]) {
			const github = strandedGithub(policy);
			const relay = await openSweepingRelay(github);
			await relay.relay.run({ kind: "stranded-sweep" });
			expect(github.posts).toEqual([]);
			expect(sweepLines(relay)).toEqual([]);
		}
	});
});
