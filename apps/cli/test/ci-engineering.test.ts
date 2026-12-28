import { createHmac, generateKeyPairSync, sign, verify } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { PilotWindow } from "@hobo/ci-agent";
import { expect, it, vi } from "vitest";
import {
	type CiEngineeringSchedules,
	prepareCiEngineering,
} from "../src/ci-engineering.js";
import type { CiEngineeringPilot } from "../src/ci-engineering-pilot.js";

const target = { repository: "example/project", installationId: 7 };
const repo = { full_name: target.repository };
const secret = "synthetic-test-webhook-secret-12345678";
const pull = {
	number: 3,
	base: { repo, sha: "a".repeat(40) },
	head: { repo, sha: "b".repeat(40) },
	state: "open",
	draft: false,
	merged: false,
	changed_files: 1,
	updated_at: "2026-01-01T00:00:00Z",
};
const change = {
	filename: "code.ts",
	status: "modified",
	additions: 1,
	deletions: 1,
	patch: "@@ -1 +1 @@\n-before\n+private-source",
};
const role = { intervalMs: 10000, enabled: () => true };
const policy = { authorize: () => true, queueEnabled: () => true };
const fixture = async (changes = [change]) => {
	const directory = await mkdtemp(join(tmpdir(), "hobo-evidence-"));
	const report = vi.fn();
	const request = vi.fn(
		async (installation: number, path: string, method?: string) => {
			if (
				installation !== 7 ||
				method !== "GET" ||
				!path.startsWith("/repos/example/project/pulls")
			)
				throw new Error("unapproved route");
			return Response.json(
				path.includes("/files?")
					? changes
					: path.includes("pulls?")
						? [{ number: 3 }]
						: { ...pull, changed_files: changes.length },
			);
		},
	);
	const resources = new Set<Awaited<ReturnType<typeof prepareCiEngineering>>>();
	return {
		report,
		request,
		async open(host: CiEngineeringSchedules) {
			const resource = await prepareCiEngineering({
				...target,
				host,
				github: { request },
				directory,
				webhookSecret: secret,
				report,
			});
			resources.add(resource);
			await resource.activate();
			return resource.evidence;
		},
		async close() {
			for (const item of resources) item.evidence.close();
			await rm(directory, { recursive: true, force: true });
		},
	};
};

it("previews without running the queue or a role, and does not suppress a later live review", async ({
	onTestFinished,
}) => {
	const f = await fixture();
	onTestFinished(f.close);
	const run = vi.fn(async () => {});
	const schedules = { review: { ...role, run } };
	const preview = await f.open({ ...policy, schedules });
	expect(preview.queueEnabled(target)).toBe(false);
	await preview.pass(target);
	expect(run).not.toHaveBeenCalled();
	expect(f.report).toHaveBeenCalledWith(
		JSON.stringify({
			event: "agent.preview",
			role: "review",
			number: 3,
			headSha: pull.head.sha,
		}),
	);
	expect(JSON.stringify(f.report.mock.calls)).not.toContain("private-source");
	preview.close();
	const live = await f.open({ ...policy, mode: "execute", schedules });
	await live.pass(target);
	expect(run).toHaveBeenCalledTimes(1);
	expect(run).toHaveBeenCalledWith(
		expect.objectContaining({ installationId: 7 }),
		expect.any(AbortSignal),
	);
});

it("resolves generated paths at the approved base and keeps source lines for review", async ({
	onTestFinished,
}) => {
	const filename = "src/client.ts";
	const f = await fixture([change, { ...change, filename, patch: "" }]);
	onTestFinished(f.close);
	const generated = vi.fn(async () => new Set([filename]));
	const run = vi.fn<ReviewRun>(async () => {});
	const scheduler = await f.open({
		...policy,
		mode: "execute",
		generated,
		schedules: { review: { ...role, run } },
	});
	await scheduler.pass({ ...target, installationId: 8 });
	expect(generated).not.toHaveBeenCalled();
	await scheduler.pass(target);
	expect(generated).toHaveBeenCalledExactlyOnceWith(
		target,
		pull.base.sha,
		expect.any(AbortSignal),
	);
	expect(run.mock.calls[0]?.[0]).toMatchObject({
		generated: [filename],
		review: {
			files: [
				{ path: change.filename, lines: [{ line: 1, text: "private-source" }] },
				{ path: filename, lines: [] },
			],
		},
	});
});

it("withholds review when the configured generated paths are unavailable", async ({
	onTestFinished,
}) => {
	const f = await fixture();
	onTestFinished(f.close);
	const run = vi.fn(async () => {});
	const scheduler = await f.open({
		...policy,
		mode: "execute",
		generated: async () => undefined,
		schedules: { review: { ...role, run } },
	});
	await scheduler.pass(target);
	expect(run).not.toHaveBeenCalled();
	expect(f.request).toHaveBeenCalledTimes(2);
});

it("rechecks permission before looking up generated paths", async ({
	onTestFinished,
}) => {
	const f = await fixture();
	onTestFinished(f.close);
	let allowed = true;
	f.request
		.mockResolvedValueOnce(Response.json([pull]))
		.mockImplementationOnce(async () => {
			allowed = false;
			return Response.json(pull);
		});
	const generated = vi.fn(async () => new Set<string>());
	const scheduler = await f.open({
		...policy,
		authorize: () => allowed,
		generated,
		schedules: { review: { ...role, run: async () => {} } },
	});
	await scheduler.pass(target);
	expect(allowed).toBe(false);
	expect(generated).not.toHaveBeenCalled();
});

it("binds signed event hints and reads to one installation, filters loops and isolates failing roles", async ({
	onTestFinished,
}) => {
	const f = await fixture();
	onTestFinished(f.close);
	let queue = true;
	let enabled = true;
	const review = vi.fn(async () => {
		throw new Error("sensitive");
	});
	const stewardship = vi.fn(async () => {});
	const denied = vi.fn(async () => {});
	const scheduler = await f.open({
		mode: "execute",
		queueEnabled: () => queue,
		authorize: (role) => role !== "issues",
		events: { ownActorId: 22, subscribe: () => {} },
		schedules: {
			review: { ...role, run: review },
			stewardship: { ...role, enabled: () => enabled, run: stewardship },
			analytics: { ...role, enabled: () => false, run: denied },
			issues: { ...role, run: denied },
		},
	});
	const other = { ...target, installationId: 8 };
	expect(scheduler.queueEnabled(other)).toBe(false);
	await scheduler.pass(other);
	expect(f.request).not.toHaveBeenCalled();
	const deliver = (
		id: number,
		installation = 7,
		key = secret,
		repository = repo,
	) => {
		const body = Buffer.from(
			JSON.stringify({
				installation: { id: installation },
				repository,
				sender: { id },
				pull_request: { number: 3 },
			}),
		);
		return scheduler.receive(
			"pull_request",
			body,
			`sha256=${createHmac("sha256", key).update(body).digest("hex")}`,
		);
	};
	expect(deliver(22)).toBe(false);
	expect(deliver(2, 8)).toBe(false);
	expect(deliver(2, 7, "bad")).toBe(false);
	expect(deliver(2, 7, secret, { full_name: "other/project" })).toBe(false);
	expect(deliver(2)).toBe(true);
	expect(deliver(2)).toBe(false);
	await scheduler.pass(target);
	expect(review).toHaveBeenCalledTimes(1);
	expect(stewardship).toHaveBeenCalledTimes(1);
	expect(denied).not.toHaveBeenCalled();
	expect(f.report).toHaveBeenCalledWith(
		JSON.stringify({ event: "agent.schedule_failed", role: "review" }),
	);
	expect(scheduler.queueEnabled(target)).toBe(true);
	queue = false;
	expect(scheduler.queueEnabled(target)).toBe(false);
	expect(deliver(3)).toBe(true);
	await scheduler.pass(target);
	expect(review).toHaveBeenCalledTimes(1);
	expect(stewardship).toHaveBeenCalledTimes(2);
	enabled = false;
	await scheduler.pass(target);
	expect(stewardship).toHaveBeenCalledTimes(2);
	scheduler.close();
	expect(deliver(5)).toBe(false);
});

it("aborts an active callback on shutdown and closes only once", async ({
	onTestFinished,
}) => {
	const f = await fixture();
	onTestFinished(f.close);
	const stop = vi.fn();
	const started = Promise.withResolvers<void>();
	const scheduler = await f.open({
		...policy,
		mode: "execute",
		schedules: {
			review: {
				...role,
				run: async (_, signal) => {
					started.resolve();
					await new Promise<void>((resolve) =>
						signal.addEventListener(
							"abort",
							() => {
								stop();
								resolve();
							},
							{ once: true },
						),
					);
				},
			},
		},
	});
	const tick = scheduler.pass(target);
	await started.promise;
	scheduler.close();
	scheduler.close();
	await tick;
	expect(stop).toHaveBeenCalledTimes(1);
	expect(scheduler.queueEnabled(target)).toBe(false);
});

type ReviewRun = NonNullable<
	CiEngineeringSchedules["schedules"]["review"]
>["run"];
const pilotScope: CiEngineeringPilot["scope"] = {
	repository: target.repository,
	installation: target.installationId,
	host: "offline",
	owner: "synthetic-owner",
	backup: "synthetic-backup",
	policy: "test",
	releaseDigest: "a".repeat(64),
	rollbackDigest: "b".repeat(64),
	dataBoundary: "synthetic-boundary",
	expiresAtMs: 5000,
	windowMs: 4000,
	maxTokens: 100,
	maxComments: 5,
	maxIssues: 1,
	observe: true,
	comments: true,
	issues: true,
};
const pilotWindow = {
	...pilotScope,
	startedAtMs: 1000,
	tokens: 0,
	comments: 0,
	issues: 0,
	paused: false,
};
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const encode = (scope: CiEngineeringPilot["scope"]) =>
	Buffer.from(JSON.stringify(scope));
const enroll = (
	change: Partial<CiEngineeringPilot["scope"]> = {},
	input: Partial<CiEngineeringPilot> = {},
): CiEngineeringPilot => {
	const scope = { ...pilotScope, ...change };
	const signature = sign(null, encode(scope), privateKey);
	return {
		scope,
		verifyScope: (candidate) =>
			verify(null, encode(candidate), publicKey, signature),
		window: () => pilotWindow,
		observations: () => [],
		...input,
	};
};
const pilotFixture = async (onTestFinished: (close: () => void) => void) => {
	vi.useFakeTimers({
		toFake: ["Date", "setInterval", "clearInterval"],
		now: 2000,
	});
	onTestFinished(() => void vi.useRealTimers());
	const f = await fixture();
	onTestFinished(f.close);
	const runs = {
		review: vi.fn(async () => {}),
		stewardship: vi.fn(async () => {}),
		analytics: vi.fn(async () => {}),
		issues: vi.fn(async () => {}),
	};
	const schedules = {
		review: { ...role, run: runs.review },
		stewardship: { ...role, run: runs.stewardship },
		analytics: { ...role, run: runs.analytics },
		issues: { ...role, run: runs.issues },
	};
	return {
		...f,
		runs,
		schedules,
		ran: () =>
			Object.entries(runs)
				.filter(([, run]) => run.mock.calls.length > 0)
				.map(([name]) => name),
		dashboards: () =>
			f.report.mock.calls
				.map(([message]) => JSON.parse(message))
				.filter(({ event }) => event.startsWith("agent.pilot")),
	};
};

it.for([
	{ flags: { comments: false, issues: false }, ran: ["analytics"] },
	{
		flags: { comments: true, issues: false },
		ran: ["review", "stewardship", "analytics"],
	},
	{ flags: { comments: false, issues: true }, ran: ["analytics", "issues"] },
	{ flags: { observe: false }, ran: [] },
])(
	"runs only the roles pilot flags $flags permit",
	async (row, { onTestFinished }) => {
		const f = await pilotFixture(onTestFinished);
		const live = await f.open({
			...policy,
			mode: "execute",
			schedules: f.schedules,
			pilot: enroll(row.flags),
		});
		await live.pass(target);
		expect(f.ran()).toEqual(row.ran);
		expect(live.queueEnabled(target)).toBe(true);
		expect(
			f
				.dashboards()
				.at(-1)
				.roles.map((entry: { role: string; state: string }) => [
					entry.role,
					entry.state,
				]),
		).toEqual(
			Object.keys(f.runs).map((name) => [
				name,
				row.ran.includes(name) ? "completed" : "paused",
			]),
		);
	},
);

it("reports an empty pilot dashboard on activation and repeats it only when it changes", async ({
	onTestFinished,
}) => {
	const f = await pilotFixture(onTestFinished);
	const scheduler = await f.open({
		...policy,
		schedules: f.schedules,
		pilot: enroll({ comments: false, issues: false }),
	});
	const role = (name: string, state: string) => ({
		role: name,
		state,
		writes: 0,
		duplicatesPrevented: 0,
		queueLagMs: 0,
		waitingForOwnerMs: 0,
		reasons: [],
	});
	const view = (state: string, evidence: string) => ({
		event: "agent.pilot",
		evidence: { state: evidence },
		telemetry: "available",
		permitted: { observe: true, comments: false, issues: false },
		paused: false,
		quotas: {
			tokens: { used: 0, limit: 100, exhausted: false, exceededBy: 0 },
			comments: { used: 0, limit: 5, exhausted: false, exceededBy: 0 },
			issues: { used: 0, limit: 1, exhausted: false, exceededBy: 0 },
		},
		roles: Object.keys(f.runs).map((name) => role(name, state)),
	});
	expect(f.dashboards()).toEqual([view("unobserved", "unobserved")]);
	await scheduler.pass(target);
	await scheduler.pass(target);
	expect(f.ran()).toEqual([]);
	expect(f.dashboards()).toEqual([
		view("unobserved", "unobserved"),
		view("completed", "available"),
	]);
	expect(JSON.stringify(f.report.mock.calls)).not.toMatch(/synthetic-/);
});

it("stops every role on pause, expiry, exhausted tokens, an unreadable window or a bad signature", async ({
	onTestFinished,
}) => {
	const f = await pilotFixture(onTestFinished);
	const denied = { observe: false, comments: false, issues: false };
	const paused = Object.keys(f.runs).map(() => "paused");
	let window: () => PilotWindow = () => pilotWindow;
	const live = await f.open({
		...policy,
		mode: "execute",
		schedules: f.schedules,
		pilot: enroll({}, { window: () => window() }),
	});
	const expectDenied = async (scheduler: typeof live) => {
		await scheduler.pass(target);
		expect(f.ran()).toEqual([]);
		const { permitted, roles } = f.dashboards().at(-1);
		expect(permitted).toEqual(denied);
		expect(roles.map(({ state }: { state: string }) => state)).toEqual(paused);
	};
	window = () => ({ ...pilotWindow, paused: true });
	await expectDenied(live);
	window = () => ({ ...pilotWindow, tokens: 100 });
	await expectDenied(live);
	window = () => {
		throw new Error("synthetic ledger failure");
	};
	await live.pass(target);
	expect(f.ran()).toEqual([]);
	expect(f.dashboards().at(-1)).toEqual({ event: "agent.pilot_unavailable" });
	window = () => pilotWindow;
	vi.setSystemTime(pilotScope.expiresAtMs);
	await expectDenied(live);
	live.close();
	vi.setSystemTime(2000);
	const { verifyScope } = enroll();
	await expectDenied(
		await f.open({
			...policy,
			mode: "execute",
			schedules: f.schedules,
			pilot: enroll({ maxTokens: 101 }, { verifyScope }),
		}),
	);
	expect(f.request).not.toHaveBeenCalled();
});

it("never widens a denied role grant and rejects a pilot for another installation", async ({
	onTestFinished,
}) => {
	const f = await pilotFixture(onTestFinished);
	const live = await f.open({
		mode: "execute",
		queueEnabled: () => false,
		authorize: (name) => name !== "review",
		schedules: {
			...f.schedules,
			issues: { ...f.schedules.issues, enabled: () => false },
		},
		pilot: enroll(),
	});
	await live.pass(target);
	expect(f.ran()).toEqual(["stewardship", "analytics"]);
	expect(live.queueEnabled(target)).toBe(false);
	for (const change of [{ installation: 8 }, { repository: "other/project" }])
		await expect(
			f.open({ ...policy, schedules: {}, pilot: enroll(change) }),
		).rejects.toThrow("CI pilot scope does not match this installation.");
});

it("merges scheduler outcomes and host observations by time within the active window", async ({
	onTestFinished,
}) => {
	const f = await pilotFixture(onTestFinished);
	f.runs.stewardship.mockRejectedValueOnce(new Error("sensitive"));
	const measured = {
		state: "waiting",
		waitingForOwnerMs: 50,
		queueLagMs: 20,
		writes: 1,
		duplicatesPrevented: 2,
	} as const;
	const failed = {
		...measured,
		state: "failed",
		failure: "provider",
	} as const;
	let window = pilotWindow;
	const live = await f.open({
		...policy,
		mode: "execute",
		schedules: f.schedules,
		pilot: enroll(
			{},
			{
				window: () => window,
				observations: () => [
					{ role: "review", atMs: 2001, ...measured },
					{ role: "analytics", atMs: 1500, ...failed },
					{ role: "issues", atMs: 999, ...failed },
				],
			},
		),
	});
	await live.pass(target);
	expect(f.dashboards().at(-1).roles).toMatchObject([
		{ role: "review", ...measured },
		{ role: "stewardship", state: "failed", writes: 0, reasons: [] },
		{ role: "analytics", state: "completed", reasons: ["provider"] },
		{ role: "issues", state: "completed", writes: 0, reasons: [] },
	]);
	expect(JSON.stringify(f.report.mock.calls)).not.toContain("sensitive");
	vi.setSystemTime(2500);
	window = { ...pilotWindow, startedAtMs: 2500 };
	await live.pass(target);
	expect(f.dashboards().at(-1)).toMatchObject({
		evidence: { state: "unobserved" },
		roles: Object.keys(f.runs).map(() => ({ state: "unobserved" })),
	});
});

it("reports evidence transport and storage failures without changing role health", async ({
	onTestFinished,
}) => {
	const f = await pilotFixture(onTestFinished);
	const scheduler = await f.open({
		...policy,
		schedules: { review: { ...role, run: f.runs.review } },
		pilot: enroll({ expiresAtMs: 90000, windowMs: 80000 }),
	});
	const expectEvidence = (evidence: { state: string; reason?: string }) =>
		expect(f.dashboards().at(-1)).toMatchObject({
			evidence,
			roles: [
				{ role: "review", state: "completed", reasons: [] },
				{ role: "stewardship", state: "unobserved" },
				{ role: "analytics", state: "unobserved" },
				{ role: "issues", state: "unobserved" },
			],
		});
	await scheduler.pass(target);
	expectEvidence({ state: "available" });
	vi.setSystemTime(12001);
	f.request.mockRejectedValueOnce(new Error("sensitive"));
	await scheduler.pass(target);
	expectEvidence({ state: "failed", reason: "transport" });
	await scheduler.pass(target);
	expectEvidence({ state: "available" });
	await expect(
		scheduler.pass({ ...target, repository: "example/.github" }),
	).rejects.toThrow();
	await scheduler.pass(target);
	expectEvidence({ state: "available" });
	const failure = vi
		.spyOn(DatabaseSync.prototype, "prepare")
		.mockImplementation(() => {
			throw new Error("sensitive");
		});
	onTestFinished(() => failure.mockRestore());
	await expect(scheduler.pass(target)).rejects.toThrow("sensitive");
	expectEvidence({ state: "failed", reason: "storage" });
	failure.mockRestore();
	f.request.mockClear();
	await scheduler.pass(target);
	expect(f.request).not.toHaveBeenCalled();
	expectEvidence({ state: "available" });
	expect(JSON.stringify(f.report.mock.calls)).not.toContain("sensitive");
});

it("aborts a running role when the pilot is paused and retries it after resuming", async ({
	onTestFinished,
}) => {
	const f = await pilotFixture(onTestFinished);
	let window = pilotWindow;
	const started = Promise.withResolvers<void>();
	const run = vi.fn<ReviewRun>(async () => {});
	run.mockImplementationOnce(async (_, signal) => {
		started.resolve();
		await new Promise((resolve) =>
			signal.addEventListener("abort", resolve, { once: true }),
		);
	});
	const live = await f.open({
		...policy,
		mode: "execute",
		schedules: { review: { ...role, run } },
		pilot: enroll(
			{ expiresAtMs: 90000, windowMs: 80000 },
			{ window: () => window },
		),
	});
	const tick = live.pass(target);
	await started.promise;
	window = { ...pilotWindow, tokens: pilotScope.maxTokens };
	vi.advanceTimersByTime(1000);
	expect(run.mock.calls[0]?.[1].aborted).toBe(false);
	window = { ...pilotWindow, paused: true };
	vi.advanceTimersByTime(1000);
	await tick;
	expect(f.dashboards().at(-1)).toMatchObject({
		paused: true,
		permitted: { observe: false },
		roles: [{ role: "review", state: "paused" }, {}, {}, {}],
	});
	window = pilotWindow;
	await live.pass(target);
	expect(run).toHaveBeenCalledTimes(1);
	expect(f.dashboards().at(-1).roles[0].state).toBe("paused");
	vi.setSystemTime(15000);
	await live.pass(target);
	expect(run).toHaveBeenCalledTimes(2);
	expect(f.dashboards().at(-1).roles[0].state).toBe("completed");
});

class LedgerWindow implements PilotWindow {
	readonly #row: PilotWindow;
	constructor(row: PilotWindow) {
		this.#row = row;
	}
	get installation() {
		return this.#row.installation;
	}
	get repository() {
		return this.#row.repository;
	}
	get policy() {
		return this.#row.policy;
	}
	get host() {
		return this.#row.host;
	}
	get releaseDigest() {
		return this.#row.releaseDigest;
	}
	get startedAtMs() {
		return this.#row.startedAtMs;
	}
	get tokens() {
		return this.#row.tokens;
	}
	get comments() {
		return this.#row.comments;
	}
	get issues() {
		return this.#row.issues;
	}
	get paused() {
		return this.#row.paused;
	}
}

it.for([
	{ tokens: Number.NaN, aborted: true },
	{ tokens: -1, aborted: true },
	{ tokens: Number.POSITIVE_INFINITY, aborted: true },
	{ tokens: pilotScope.maxTokens, aborted: false },
])(
	"aborts a role running on a ledger object with $tokens tokens: $aborted",
	async ({ tokens, aborted }, { onTestFinished }) => {
		const f = await pilotFixture(onTestFinished);
		let window = new LedgerWindow(pilotWindow);
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const run = vi.fn<ReviewRun>(async () => {
			started.resolve();
			await finish.promise;
		});
		const live = await f.open({
			...policy,
			mode: "execute",
			schedules: { review: { ...role, run } },
			pilot: enroll({}, { window: () => window }),
		});
		const tick = live.pass(target);
		await started.promise;
		vi.advanceTimersByTime(1000);
		expect(run.mock.calls[0]?.[1].aborted).toBe(false);
		window = new LedgerWindow({ ...pilotWindow, tokens });
		vi.advanceTimersByTime(1000);
		expect(run.mock.calls[0]?.[1].aborted).toBe(aborted);
		finish.resolve();
		await tick;
	},
);

it.for(["waiting", "failed"] as const)(
	"keeps a role %s until its next pass when the host recorded it for one of two pull requests",
	async (state, { onTestFinished }) => {
		const f = await pilotFixture(onTestFinished);
		let recorded: ReturnType<CiEngineeringPilot["observations"]> = [];
		const run = vi.fn(async () => {});
		run.mockImplementationOnce(async () => {
			recorded = [
				{
					role: "analytics",
					state,
					atMs: Date.now(),
					waitingForOwnerMs: 0,
					queueLagMs: 0,
					writes: 0,
					duplicatesPrevented: 0,
				},
			];
			vi.setSystemTime(Date.now() + 5);
		});
		const live = await f.open({
			...policy,
			mode: "execute",
			schedules: { analytics: { ...role, run } },
			pilot: enroll(
				{ expiresAtMs: 90000, windowMs: 80000 },
				{ observations: () => recorded },
			),
		});
		const health = () =>
			f
				.dashboards()
				.at(-1)
				.roles.find((entry: { role: string }) => entry.role === "analytics");
		f.request.mockImplementation(async (_, path) =>
			Response.json(
				path.includes("/files?")
					? [change]
					: path.includes("pulls?")
						? [{ number: 3 }, { number: 4 }]
						: { ...pull, number: Number(path.split("/").at(-1)) },
			),
		);
		await live.pass(target);
		expect(run).toHaveBeenCalledTimes(2);
		expect(health()).toMatchObject({ state });
		vi.setSystemTime(3000);
		await live.pass(target);
		expect(run).toHaveBeenCalledTimes(2);
		expect(health()).toMatchObject({ state });
		vi.setSystemTime(15000);
		await live.pass(target);
		expect(run).toHaveBeenCalledTimes(4);
		expect(health()).toMatchObject({ state: "completed" });
	},
);

it.for([
	{ queueLagMs: -1, atMs: 2000 },
	{ queueLagMs: 0, atMs: Number.NaN },
	{ queueLagMs: 0, atMs: -1 },
])(
	"keeps quotas and role health when the host's observations are invalid: %o",
	async (invalid, { onTestFinished }) => {
		const f = await pilotFixture(onTestFinished);
		const scheduler = await f.open({
			...policy,
			schedules: f.schedules,
			pilot: enroll(
				{},
				{
					window: () => ({ ...pilotWindow, comments: 7 }),
					observations: () => [
						{
							role: "review",
							state: "completed",
							waitingForOwnerMs: 0,
							...invalid,
							writes: 0,
							duplicatesPrevented: 0,
						},
					],
				},
			),
		});
		await scheduler.pass(target);
		expect(f.dashboards().at(-1)).toMatchObject({
			telemetry: "unavailable",
			quotas: {
				comments: { used: 7, limit: 5, exhausted: true, exceededBy: 2 },
			},
			roles: Object.keys(f.runs).map((name) => ({
				role: name,
				state: "completed",
			})),
		});
	},
);

it("reports a role as failed when its finished run cannot be recorded", async ({
	onTestFinished,
}) => {
	const f = await pilotFixture(onTestFinished);
	const live = await f.open({
		...policy,
		mode: "execute",
		schedules: {
			review: {
				...role,
				run: async () => {
					const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
					onTestFinished(() => prepare.mockRestore());
					prepare.mockImplementationOnce(() => {
						throw new Error("sensitive");
					});
				},
			},
		},
		pilot: enroll(),
	});
	await live.pass(target);
	expect(f.dashboards().at(-1).roles[0]).toMatchObject({
		role: "review",
		state: "failed",
	});
});

it("blames a pass timeout on the role still running and ignores its late result", async ({
	onTestFinished,
}) => {
	const f = await pilotFixture(onTestFinished);
	const timeout = new AbortController();
	const limit = vi.spyOn(AbortSignal, "timeout");
	limit.mockReturnValueOnce(timeout.signal);
	onTestFinished(() => limit.mockRestore());
	const started = Promise.withResolvers<void>();
	const abandoned = Promise.withResolvers<void>();
	const run = vi.fn<ReviewRun>(async () => {});
	run.mockImplementationOnce(async () => {
		started.resolve();
		await abandoned.promise;
	});
	const live = await f.open({
		...policy,
		mode: "execute",
		schedules: { review: { ...role, run } },
		pilot: enroll(),
	});
	const tick = live.pass(target);
	await started.promise;
	expect(vi.getTimerCount()).toBe(1);
	timeout.abort();
	await tick;
	expect(vi.getTimerCount()).toBe(0);
	expect(f.dashboards().at(-1)).toMatchObject({
		evidence: { state: "available" },
		roles: [{ role: "review", state: "failed" }, {}, {}, {}],
	});
	await live.pass(target);
	expect(run).toHaveBeenCalledTimes(2);
	abandoned.reject(new Error("late"));
	await vi.waitFor(() =>
		expect(f.report).toHaveBeenLastCalledWith(
			JSON.stringify({ event: "agent.schedule_failed", role: "review" }),
		),
	);
	await live.pass(target);
	expect(f.dashboards().at(-1).roles[0].state).toBe("completed");
});
