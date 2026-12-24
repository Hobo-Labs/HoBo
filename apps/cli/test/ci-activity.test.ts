import "../../../test/setup/isolated-git-environment.js";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { create, toJsonString } from "@bufbuild/protobuf";
import {
	DesiredCiPolicySchema,
	defineCiPolicy,
	type JobReceipt,
	type Lease,
	LeaseSchema,
	type RunnerRouteEvent,
	RunnerRouteEventSchema,
	RunnerRouteRequestSchema,
} from "@hobo/ci-core";
import { SqliteRouteJournal } from "@hobo/ci-core/runner-order/journal-sqlite";
import {
	InMemoryInsightStore,
	InMemoryRouteJournal,
} from "@hobo/ci-core/runner-order/testing";
import { githubCiProviders } from "@hobo/ci-gh-actions/provider-contracts";
import { createHoboCli } from "@hobo/commands";
import { afterEach, describe, expect, it } from "vitest";
import {
	CI_ACTIVITY_COMMAND,
	decodeActivityCursor,
	encodeActivityCursor,
	parseRun,
	parseSince,
} from "../src/ci-activity.js";
import { createCiCommand } from "../src/ci-command.js";
import { CI_COMMANDS } from "../src/ci-commands.js";
import {
	FAKE_OWNER_STORE,
	FAKE_RELAY_ORIGIN,
	type FakeReadApi,
	fakeOwnerCredentials,
	fakeReadApiFetch,
} from "./support/ci-read-api-fake.js";

const DAY = 86_400_000;
const NOW = 1_763_337_600_000;
const ACCOUNT = "acct-1";

type Decided = Readonly<{
	atMs: number;
	jobId: string;
	repository?: string;
	runId?: number;
	outcome?: string;
	runner?: string;
	step?: string;
	machineId?: string;
	reason?: string;
	skipped?: readonly Readonly<{
		key: string;
		reason: string;
		detail?: string;
	}>[];
}>;

function request(repository: string, runId: number) {
	return create(RunnerRouteRequestSchema, {
		repository,
		private: true,
		event: "push",
		runId,
		runAttempt: 1,
		job: "route",
		inputs: [{ key: "github", labels: ["ubuntu-24.04"] }],
	});
}

function decided(init: Decided): RunnerRouteEvent {
	return create(RunnerRouteEventSchema, {
		type: "runner.route.Decided",
		accountId: ACCOUNT,
		atMs: init.atMs,
		request: request(init.repository ?? "octo/app", init.runId ?? 1),
		decision: {
			outcome: init.outcome ?? "routed",
			runner: init.runner ?? "ubuntu-24.04",
			step: init.step ?? "github",
			machineId: init.machineId ?? "",
			reason: init.reason ?? "",
			skipped: (init.skipped ?? []).map((skip) => ({
				key: skip.key,
				reason: skip.reason,
				detail: skip.detail ?? "",
			})),
		},
		mode: "relay",
		node: "node-1",
		jobId: init.jobId,
	});
}

function requested(atMs: number, jobId: string, runId = 1): RunnerRouteEvent {
	return create(RunnerRouteEventSchema, {
		type: "runner.route.Requested",
		accountId: ACCOUNT,
		atMs,
		request: request("octo/app", runId),
		mode: "relay",
		node: "node-1",
		jobId,
	});
}

function api(init: Partial<FakeReadApi> = {}): FakeReadApi {
	return {
		accountId: ACCOUNT,
		repositories: [{ name: "octo/app", public: false }],
		journal: new InMemoryRouteJournal(),
		insights: undefined,
		minutes: undefined,
		nowMs: () => NOW,
		asked: [],
		...init,
	};
}

const RELAY_ENV = { HOBO_CI_RELAY_URL: FAKE_RELAY_ORIGIN };

const directories: string[] = [];
afterEach(async () => {
	await Promise.all(
		directories
			.splice(0)
			.map((path) => rm(path, { recursive: true, force: true })),
	);
});

async function temporaryDirectory(prefix: string): Promise<string> {
	const path = await realpath(await mkdtemp(join(tmpdir(), prefix)));
	directories.push(path);
	return path;
}

const EMPTY_HOBO_HOME = join(tmpdir(), "hobo-ci-activity-no-home");

async function run(
	readApi: FakeReadApi,
	args: readonly string[],
	env: NodeJS.ProcessEnv = RELAY_ENV,
	cwd: string = tmpdir(),
	store: Readonly<Record<string, string>> = FAKE_OWNER_STORE,
	fetch: ReturnType<typeof fakeReadApiFetch> = fakeReadApiFetch(readApi),
) {
	const cli = createHoboCli({
		commands: {
			ci: createCiCommand({
				env: { HOBO_HOME: EMPTY_HOBO_HOME, ...env },
				ownerCredentials: fakeOwnerCredentials(store),
				now: () => NOW,
				fetch,
				commands: [CI_ACTIVITY_COMMAND],
			}),
		},
	});
	const result = await cli.run(["ci", "activity", ...args], { cwd });
	return { ...result, output: result.stdout + result.stderr };
}

async function configuredCheckout(
	relayOrigin: string | undefined,
	hoboRelay?: string,
) {
	const root = await temporaryDirectory("hobo-ci-activity-checkout-");
	execFileSync("git", ["init", "-q", root]);
	const policy = JSON.parse(
		toJsonString(
			DesiredCiPolicySchema,
			defineCiPolicy(
				{
					accountId: ACCOUNT,
					tenantId: ACCOUNT,
					pool: { label: "hobo", os: "linux", architecture: "x64" },
					providers: [
						{
							id: "gh",
							kind: "github",
							connectionRef: "gh",
							runsOn: "ubuntu-24.04",
						},
					],
					budget: {
						scope: "ci-account",
						currency: "USD",
						period: "manual",
						timeZone: "UTC",
						limitMicros: 1,
					},
					routing: {
						strategy: "min-cost",
						noEligibleProvider: "queue",
						unknownAllocation: "zero",
					},
					thresholds: [],
				},
				githubCiProviders,
			),
		),
	);
	await mkdir(join(root, ".hobo"), { recursive: true });
	await writeFile(
		join(root, ".hobo", "ci.json"),
		JSON.stringify({
			defaultEnvironment: "production",
			environments: {
				production: {
					relayOrigin,
					jobAdmission: "push",
					engines: ["gh-actions"],
					policy,
				},
			},
		}),
	);
	if (hoboRelay !== undefined)
		await writeFile(
			join(root, ".hobo", "hobo.json"),
			JSON.stringify({ relay: { origin: hoboRelay } }),
		);
	const subdirectory = join(root, "packages", "app");
	await mkdir(subdirectory, { recursive: true });
	return { root, subdirectory };
}

async function runJson(readApi: FakeReadApi, args: readonly string[]) {
	const result = await run(readApi, [...args, "--json"]);
	return { ...result, envelope: JSON.parse(result.stdout) };
}

async function journalOf(events: readonly RunnerRouteEvent[]) {
	const journal = new InMemoryRouteJournal();
	for (const event of events) await journal.record(event);
	return journal;
}

describe("hobo ci activity", () => {
	it("is wired into the hobo ci command table", () => {
		expect(CI_COMMANDS.map((command) => command.name)).toContain("activity");
	});

	it("lists each relay job newest first with where it ran, why, and every step passed over", async () => {
		const journal = await journalOf([
			requested(NOW - 2 * DAY - 1000, "job-1"),
			decided({
				atMs: NOW - 2 * DAY,
				jobId: "job-1",
				runner: "depot-ubuntu-24.04",
				step: "depot",
				skipped: [
					{ key: "machine", reason: "machine_paused" },
					{ key: "fleet", reason: "fleet_full", detail: "8 of 8 busy" },
				],
			}),
			decided({ atMs: NOW - DAY, jobId: "job-2", runId: 2 }),
		]);
		const result = await run(api({ journal }), []);
		expect(result.exitCode).toBe(0);
		const lines = result.stdout.split("\n");
		const second = lines.findIndex((line) => line.includes("run 2/1"));
		const first = lines.findIndex((line) => line.includes("run 1/1"));
		expect(second).toBeGreaterThan(0);
		expect(first).toBeGreaterThan(second);
		expect(result.stdout).toContain("ran on depot-ubuntu-24.04 (depot)");
		expect(result.stdout).toContain("Routed to depot-ubuntu-24.04 (depot).");
		expect(result.stdout).toContain("passed over machine:");
		expect(result.stdout).toContain("passed over fleet:");
		expect(result.stdout).toContain("8 of 8 busy");
	});

	it("filters by the step that took the job, outcome, machine and repository", async () => {
		const journal = await journalOf([
			decided({
				atMs: NOW - 3 * DAY,
				jobId: "a",
				runner: "depot-ubuntu-24.04",
				step: "depot",
			}),
			decided({ atMs: NOW - 2 * DAY, jobId: "b", runId: 2 }),
			decided({
				atMs: NOW - DAY,
				jobId: "c",
				runId: 3,
				outcome: "none",
				runner: "",
				step: "",
				reason: "No runner available. depot: over the spend limit.",
			}),
			decided({
				atMs: NOW - DAY,
				jobId: "d",
				runId: 4,
				runner: "hobo-machine-studio",
				step: "machine",
				machineId: "studio",
			}),
		]);
		const readApi = api({ journal });
		const depot = await runJson(readApi, ["--runner", "depot"]);
		expect(
			depot.envelope.data.entries.map(
				(entry: { jobId: string }) => entry.jobId,
			),
		).toEqual(["a"]);
		const none = await runJson(readApi, ["--outcome", "none"]);
		expect(none.envelope.data.entries).toHaveLength(1);
		expect(none.envelope.data.entries[0].why).toContain("spend limit");
		const machine = await runJson(readApi, ["--machine", "studio"]);
		expect(
			machine.envelope.data.entries.map(
				(entry: { jobId: string }) => entry.jobId,
			),
		).toEqual(["d"]);
		await runJson(readApi, ["--repo", "octo/app"]);
		expect(readApi.asked.at(-1)).toContain("repository=octo%2Fapp");
	});

	it("shows nothing older than the journal keeps (90 days)", async () => {
		const db = new DatabaseSync(":memory:");
		let clock = NOW - 100 * DAY;
		const journal = new SqliteRouteJournal(db, { nowMs: () => clock });
		for (let day = 100; day >= 1; day -= 1) {
			clock = NOW - day * DAY;
			await journal.record(
				decided({
					atMs: clock,
					jobId: `job-${day}`,
					runId: day,
					runner: "depot-ubuntu-24.04",
					step: "depot",
				}),
			);
		}
		clock = NOW;
		journal.prune();
		const result = await runJson(api({ journal }), [
			"--since",
			"90d",
			"--runner",
			"depot",
			"--limit",
			"500",
		]);
		const entries: { atMs: number }[] = result.envelope.data.entries;
		expect(entries).toHaveLength(90);
		expect(entries.every((entry) => entry.atMs >= NOW - 90 * DAY)).toBe(true);
	});

	it("stops at the read API's depth and says the read was cut short", async () => {
		const events: RunnerRouteEvent[] = [];
		for (let index = 0; index < 1100; index += 1)
			events.push(
				decided({
					atMs: NOW - index * 60_000,
					jobId: `j${index}`,
					runId: index,
				}),
			);
		const readApi = api({ journal: await journalOf(events) });
		const result = await runJson(readApi, ["--limit", "500"]);
		expect(result.envelope.data.truncated).toBe(true);
		expect(
			readApi.asked.filter((path) =>
				path.startsWith("/ci/accounts/self/routes"),
			),
		).toHaveLength(5);
		const text = await run(readApi, ["--limit", "1"]);
		expect(text.stdout).toContain("Only the newest 1000 journal entries");
	});

	it("finds the relay in .hobo/ci.json from a subdirectory of the checkout", async () => {
		const { subdirectory } = await configuredCheckout(FAKE_RELAY_ORIGIN);
		const result = await run(
			api({ journal: await journalOf([decided({ atMs: NOW, jobId: "j1" })]) }),
			["--json"],
			{},
			subdirectory,
		);
		expect(result.exitCode, result.output).toBe(0);
		const envelope = JSON.parse(result.stdout);
		expect(envelope.data.relay).toBe(FAKE_RELAY_ORIGIN);
		expect(envelope.data.entries).toHaveLength(1);
	});

	it("takes HoBo's CI relay from .hobo/hobo.json when the environment names none", async () => {
		const { subdirectory } = await configuredCheckout(
			undefined,
			FAKE_RELAY_ORIGIN,
		);
		const result = await run(api(), ["--json"], {}, subdirectory);
		expect(result.exitCode, result.output).toBe(0);
		expect(JSON.parse(result.stdout).data.relay).toBe(FAKE_RELAY_ORIGIN);
	});

	it("prefers the environment's relayOrigin to HoBo's CI relay", async () => {
		const { subdirectory } = await configuredCheckout(
			FAKE_RELAY_ORIGIN,
			"https://hobo-relay.example.test",
		);
		const result = await run(api(), ["--json"], {}, subdirectory);
		expect(result.exitCode, result.output).toBe(0);
		expect(JSON.parse(result.stdout).data.relay).toBe(FAKE_RELAY_ORIGIN);
	});

	it("prefers .hobo/ci.json to HOBO_CI_RELAY_URL, as hobo ci status does", async () => {
		const { subdirectory } = await configuredCheckout(FAKE_RELAY_ORIGIN);
		const result = await run(
			api(),
			["--json"],
			{
				HOBO_CI_RELAY_URL: "https://elsewhere.example.test",
			},
			subdirectory,
		);
		expect(result.exitCode, result.output).toBe(0);
		expect(JSON.parse(result.stdout).data.relay).toBe(FAKE_RELAY_ORIGIN);
	});

	it("falls back to the link hobo ci setup saved for the checkout", async () => {
		const root = await temporaryDirectory("hobo-ci-activity-linked-");
		execFileSync("git", ["init", "-q", root]);
		const home = await temporaryDirectory("hobo-ci-activity-home-");
		await mkdir(join(home, "ci", "links"), { recursive: true });
		await writeFile(
			join(
				home,
				"ci",
				"links",
				`${createHash("sha256").update(root).digest("hex")}.json`,
			),
			JSON.stringify({
				relayOrigin: FAKE_RELAY_ORIGIN,
				accountId: ACCOUNT,
				repository: "octo/app",
			}),
		);
		const env = { HOBO_HOME: home };
		const linked = await run(
			api(),
			["--repo", "octo/app", "--json"],
			env,
			root,
		);
		expect(linked.exitCode, linked.output).toBe(0);
		expect(JSON.parse(linked.stdout).data.relay).toBe(FAKE_RELAY_ORIGIN);
		const other = await run(api(), ["--repo", "octo/other"], env, root);
		expect(other.exitCode).not.toBe(0);
		expect(other.output).toContain("--relay");
	});

	it("reports a token file it cannot read as a missing credential without naming it", async () => {
		const result = await run(
			api(),
			["--json", "--token-file", join(tmpdir(), "hobo-ci-no-such-token")],
			{ HOBO_CI_RELAY_URL: FAKE_RELAY_ORIGIN },
		);
		expect(result.exitCode).not.toBe(0);
		const envelope = JSON.parse(result.stdout);
		expect(envelope.code).toBe("HOBO_CI_AUTH_REQUIRED");
		expect(envelope.message).toContain("--token-file");
		expect(envelope.message).not.toContain("hobo-ci-no-such-token");
	});

	it("pages newest first and resumes from the printed cursor", async () => {
		const journal = await journalOf([
			decided({ atMs: NOW - 3 * DAY, jobId: "a", runId: 1 }),
			decided({ atMs: NOW - 2 * DAY, jobId: "b", runId: 2 }),
			decided({ atMs: NOW - DAY, jobId: "c", runId: 3 }),
		]);
		const readApi = api({ journal });
		const first = await runJson(readApi, ["--limit", "2"]);
		expect(
			first.envelope.data.entries.map(
				(entry: { jobId: string }) => entry.jobId,
			),
		).toEqual(["c", "b"]);
		const next: string = first.envelope.data.next;
		expect(next).toBeTruthy();
		const second = await runJson(readApi, ["--limit", "2", "--cursor", next]);
		expect(
			second.envelope.data.entries.map(
				(entry: { jobId: string }) => entry.jobId,
			),
		).toEqual(["a"]);
		expect(second.envelope.data.next).toBeNull();
		const text = await run(readApi, ["--limit", "2"]);
		expect(text.stdout).toContain(`--cursor ${next}`);
	});

	it("reads the journal page by page", async () => {
		const events: RunnerRouteEvent[] = [];
		for (let index = 0; index < 450; index += 1)
			events.push(
				decided({
					atMs: NOW - index * 60_000,
					jobId: `j${index}`,
					runId: index,
				}),
			);
		const readApi = api({ journal: await journalOf(events) });
		const result = await runJson(readApi, ["--limit", "500"]);
		expect(result.envelope.data.entries).toHaveLength(450);
		expect(result.envelope.data.truncated).toBe(false);
		expect(
			readApi.asked.filter((path) =>
				path.startsWith("/ci/accounts/self/routes"),
			),
		).toHaveLength(3);
	});

	it("says a job asked and not yet answered is pending", async () => {
		const journal = await journalOf([requested(NOW - 60_000, "job-9")]);
		const result = await runJson(api({ journal }), []);
		expect(result.envelope.data.entries[0].outcome).toBe("pending");
	});

	it("says so when the relay keeps no journal, and never guesses from GitHub", async () => {
		const result = await runJson(api({ journal: undefined }), []);
		expect(result.exitCode).not.toBe(0);
		expect(result.envelope.code).toBe("HOBO_CI_NOT_STORED_HERE");
		expect(result.envelope.message).toContain("no route journal");
	});

	it("needs a relay and a credential, and reports a refused credential", async () => {
		const readApi = api();
		const noRelay = await run(readApi, [], {});
		expect(noRelay.exitCode).not.toBe(0);
		expect(noRelay.output).toContain("--relay");
		const noToken = await run(
			readApi,
			["--json"],
			{ HOBO_CI_RELAY_URL: FAKE_RELAY_ORIGIN },
			tmpdir(),
			{},
		);
		expect(JSON.parse(noToken.stdout)).toMatchObject({
			code: "HOBO_CI_AUTH_REQUIRED",
		});
		expect(noToken.output).toContain("owner://HOBO_CI_ACCOUNT_TOKEN");
		expect(noToken.output).toContain("choose_secret_store");
		const refused = await run(
			readApi,
			["--json"],
			{ HOBO_CI_RELAY_URL: FAKE_RELAY_ORIGIN },
			tmpdir(),
			{ HOBO_CI_ACCOUNT_TOKEN: "wrong" },
		);
		expect(JSON.parse(refused.stdout).code).toBe("HOBO_CI_AUTH_REQUIRED");
		const unreachable = await run(readApi, ["--json"], {
			HOBO_CI_RELAY_URL: "https://elsewhere.example.test",
		});
		expect(JSON.parse(unreachable.stdout).code).toBe("HOBO_CI_RELAY_ERROR");
		const plain = await run(readApi, [], {
			HOBO_CI_RELAY_URL: "http://relay.example.test",
		});
		expect(plain.output).toContain("HTTPS relay origin");
	});

	it("rejects options it does not take", async () => {
		const readApi = api();
		for (const args of [
			["--outcome", "lost"],
			["--since", "yesterday"],
			["--limit", "0"],
			["--cursor", "nope"],
			["--bogus"],
		]) {
			const result = await run(readApi, args);
			expect(result.exitCode, args.join(" ")).not.toBe(0);
		}
		expect(readApi.asked).toEqual([]);
	});
});

const DEPOT = "depot-ubuntu-24.04";

type RoutedJob = Readonly<{
	id: number;
	label: string;
	name?: string;
	queuedAtMs?: number;
}>;

async function runHistory(
	jobs: readonly RoutedJob[],
	attempt = 1,
): Promise<InMemoryInsightStore> {
	const store = new InMemoryInsightStore();
	const fact = (job: RoutedJob, relay: boolean, runMs: number) => ({
		id: job.id,
		name: job.name ?? "Build and test",
		labels: [job.label],
		conclusion: "success" as const,
		queuedAtMs: job.queuedAtMs ?? NOW - DAY,
		startedAtMs: NOW - DAY + 30_000,
		completedAtMs: NOW - DAY + 30_000 + runMs,
		steps: [],
		billed: true,
		relay,
	});
	await store.ingest({
		id: 1,
		attempt,
		repository: "octo/app",
		workflow: "CI",
		workflowPath: "workflows/ci.yml",
		event: "push",
		branch: "main",
		defaultBranch: "main",
		headSha: "0123456789abcdef0123456789abcdef01234567",
		actor: "octocat",
		conclusion: "success",
		createdAtMs: NOW - DAY,
		completedAtMs: NOW - DAY + 700_000,
		jobs: [
			fact({ id: 70, label: "ubuntu-24.04", name: "route" }, true, 1000),
			...jobs.map((job) => fact(job, false, 600_000)),
		],
	});
	return store;
}

function lease(init: Partial<Omit<Lease, "$typeName" | "$unknown">>): Lease {
	return create(LeaseSchema, {
		id: "lease-1",
		accountId: ACCOUNT,
		provider: "depot",
		repository: "octo/app",
		originalRunId: 1,
		runAttempt: 1,
		jobId: 71,
		actualJobId: 71,
		runsOn: DEPOT,
		state: "completed",
		reservedMinutes: 15,
		reservedPaidMicros: 90_000,
		settledAt: new Date(NOW - DAY + 700_000).toISOString(),
		usageCompletedAt: new Date(NOW - DAY + 650_000).toISOString(),
		billedMinutes: 10,
		paidMicros: 60_000,
		usageProvenance: "estimated",
		...init,
	});
}

const FLEET = { runner: "hobo", step: "fleet" } as const;

async function receiptApi(
	decision: Partial<Decided>,
	init: Partial<FakeReadApi> = {},
): Promise<FakeReadApi> {
	return api({
		journal: await journalOf([
			decided({
				atMs: NOW - DAY,
				jobId: "j1",
				skipped: [{ key: "machine", reason: "machine_paused" }],
				...decision,
			}),
			decided({ atMs: NOW - DAY, jobId: "j2", runId: 2 }),
		]),
		insights: await runHistory([{ id: 71, label: decision.runner ?? "hobo" }]),
		leases: [],
		...init,
	});
}

async function receiptOf(readApi: FakeReadApi, runArg = "1") {
	const text = await run(readApi, ["--run", runArg]);
	expect(text.exitCode, text.output).toBe(0);
	const json = await runJson(readApi, ["--run", runArg]);
	const receipts: readonly JobReceipt[] = json.envelope.data.receipts;
	expect(text.stdout).toContain(json.envelope.message);
	expect(receipts.map((receipt) => receipt.decision)).toEqual(
		json.envelope.data.entries,
	);
	const [receipt] = receipts;
	if (!receipt || receipts.length !== 1)
		throw new Error(`expected one receipt, got ${receipts.length}`);
	for (const part of [
		receipt.run,
		receipt.reservation,
		receipt.estimate,
		receipt.observedUsage,
		receipt.reconciliation,
	])
		if (part.status === "unknown")
			expect(text.stdout).toContain(`unknown: ${part.reason}`);
	return { receipt, text: text.stdout, asked: readApi.asked };
}

function relayDecision(
	mode: "lease" | "provider",
	jobId: string,
	job: string,
	runId = 1,
): RunnerRouteEvent {
	return create(RunnerRouteEventSchema, {
		type: "runner.route.Decided",
		accountId: ACCOUNT,
		atMs: NOW - DAY,
		request: {
			repository: "octo/app",
			runId: BigInt(runId),
			runAttempt: 1,
			job,
		},
		decision: {
			outcome: "routed",
			runner: DEPOT,
			step: "depot",
			skipped: [
				{
					key: "blacksmith",
					reason: "budget_limit",
					detail: "offer paid: over its budget",
				},
			],
		},
		mode,
		node: "relay-1",
		jobId,
	});
}

describe("the relay's own decisions", () => {
	it("fails with the reason when the credential can read no repository", async () => {
		const error =
			"this token can read no repository: none is connected to its account through a GitHub installation the token is bound to";
		const result = await run(
			api(),
			[],
			RELAY_ENV,
			tmpdir(),
			FAKE_OWNER_STORE,
			async () => Response.json({ code: "not-found", error }, { status: 404 }),
		);
		expect(result.exitCode).not.toBe(0);
		expect(result.output).toContain(error);
		expect(result.output).not.toContain("No routing decision matches");
	});

	it("joins a lease decision to its lease and says it did not walk the order", async () => {
		const { receipt, text } = await receiptOf(
			api({
				journal: await journalOf([
					relayDecision("lease", "lease-1", "Build and test"),
				]),
				insights: await runHistory([{ id: 71, label: DEPOT }]),
				leases: [lease({})],
			}),
		);
		expect(receipt.decision).toMatchObject({
			mode: "lease",
			leaseId: "lease-1",
		});
		expect(receipt.run).toMatchObject({
			status: "finished",
			matchedBy: "lease",
		});
		expect(receipt.reservation).toMatchObject({
			status: "recorded",
			leaseId: "lease-1",
		});
		for (const line of [
			`routed to ${DEPOT} (depot)`,
			"it did not walk the committed runner order",
			"    lease lease-1",
			"(job 71, matched by its lease)",
			"passed over blacksmith:",
			"offer paid: over its budget",
			"held, not a charge",
		])
			expect(text).toContain(line);
		expect(text).not.toContain("ran on depot");
	});

	it("shows a provider pick without a lease or a reservation", async () => {
		const { receipt, text } = await receiptOf(
			api({
				journal: await journalOf([
					relayDecision("provider", "provider-1", "runner route (linux-x64)"),
				]),
				insights: await runHistory([]),
				leases: [lease({})],
			}),
		);
		expect(receipt.decision).toMatchObject({ mode: "provider", leaseId: "" });
		expect(receipt.reservation.status).toBe("unknown");
		expect(receipt.observedUsage.status).toBe("unknown");
		expect(text).toContain("the account's provider priority");
		expect(text).not.toContain("lease lease-1");
	});

	it("says no decision is recorded instead of showing a choice", async () => {
		const readApi = api({
			journal: await journalOf([
				relayDecision("lease", "lease-2", "Build and test", 2),
			]),
		});
		const text = await run(readApi, ["--run", "1"]);
		expect(text.exitCode, text.output).toBe(0);
		expect(text.stdout).toContain(
			"no decision recorded: the job has no lease yet",
		);
		expect(text.stdout).not.toContain("routed to");
		const since = await run(readApi, ["--run", "1", "--since", "2d"]);
		expect(since.stdout).toContain("no decision recorded");
		const listed = await run(readApi, ["--run", "2"]);
		expect(listed.stdout).toContain(
			"A job of this run that is not listed: no decision recorded: the job has no lease yet",
		);
		const none = await run(api({ journal: await journalOf([]) }), []);
		expect(none.stdout).toContain("the hosted relay for 24 hours");
		const filtered = await run(readApi, ["--run", "2", "--outcome", "none"]);
		expect(filtered.stdout).toContain("No routing decision matches");
		expect(filtered.stdout).not.toContain("no decision recorded");
		const json = await runJson(readApi, ["--run", "1"]);
		expect(json.envelope.data).toMatchObject({ entries: [], receipts: [] });
		expect(text.stdout).toContain(json.envelope.message);
	});
});

describe("hobo ci activity --run", () => {
	it("links one job to its reservation, estimate and a late provider-final overrun", async () => {
		const settled = await receiptOf(
			await receiptApi(FLEET, { leases: [lease({})] }),
		);
		expect(settled.receipt.observedUsage).toMatchObject({
			status: "estimated",
			paidMicros: 60_000,
		});
		expect(settled.receipt.reconciliation.status).toBe("unknown");
		expect(settled.text).toContain("HoBo's own estimate, not a bill");

		const late = await receiptOf(
			await receiptApi(FLEET, {
				leases: [
					lease({
						usageProvenance: "provider-final",
						usageEvidenceRef: "usage:line-7",
						settledAt: new Date(NOW).toISOString(),
						billedMinutes: 25,
						paidMicros: 150_000,
					}),
				],
			}),
		);
		expect(late.receipt).toMatchObject({
			decision: { runner: "hobo", step: "fleet" },
			run: { status: "finished", jobId: 71, matchedBy: "label" },
			reservation: { status: "recorded", paidMicros: 90_000 },
			estimate: { status: "vendor-list", listMicros: 60_000 },
			observedUsage: { status: "provider-final", paidMicros: 150_000 },
			reconciliation: {
				status: "over-reservation",
				overReservationMinutes: 10,
				overReservationMicros: 60_000,
				overEstimateMicros: 90_000,
			},
		});
		for (const line of [
			"passed over machine:",
			"run: Build and test (job 71, matched by its runner label) success; waited 0.5 min, ran 10 min",
			"reservation: 15 min (0 min included) and $0.09 on depot, lease lease-1 completed; held, not a charge",
			"list-price estimate: $0.06 for 10 min at $0.006 a minute on depot; the vendor's list price",
			"observed usage: $0.15, 25 min recorded (0 min included); final from the provider, evidence usage:line-7",
			"reconciliation: over the reservation: $0.06 over the reservation, 10 min over the reservation, $0.09 over the list-price estimate",
		])
			expect(late.text).toContain(line);
		expect(late.text).not.toContain("run 2/1");
		expect(late.asked).toContain(
			"/ci/accounts/self/runs/1/1/jobs?repository=octo%2Fapp&limit=200",
		);
	});

	it("marks a modeled price and leaves an unmetered label unknown", async () => {
		const modeled = await receiptOf(
			await receiptApi({
				runner: "blacksmith-4vcpu-ubuntu-2404",
				step: "blacksmith",
			}),
		);
		expect(modeled.receipt.estimate).toMatchObject({
			status: "modeled",
			provider: "blacksmith",
			listMicros: 80_000,
		});
		expect(modeled.text).toContain(
			"modeled by HoBo, not a price the vendor prints",
		);
		expect(modeled.receipt.reservation.status).toBe("unknown");

		const unmetered = await receiptOf(
			await receiptApi({ runner: "tuist-macos", step: "tuist" }),
		);
		expect(unmetered.receipt.estimate).toEqual({
			status: "unknown",
			reason:
				"tuist-macos (tuist) is unmetered here: the hosted per-minute price list has no entry for it, so its cost is unknown, not zero",
		});
	});

	it("says what the relay does not store instead of failing or guessing", async () => {
		const noHistory = await receiptOf(
			await receiptApi(FLEET, { insights: undefined, leases: [lease({})] }),
		);
		expect(noHistory.receipt.run).toEqual({
			status: "unknown",
			reason: "the relay stores no run history for this run attempt",
		});
		const otherAttempt = await receiptOf(
			await receiptApi(FLEET, {
				insights: await runHistory([{ id: 71, label: "hobo" }], 2),
			}),
		);
		expect(otherAttempt.receipt.run).toEqual(noHistory.receipt.run);
		const { leases: _leases, ...withoutLeases } = await receiptApi(FLEET);
		expect((await receiptOf(withoutLeases)).receipt.reservation).toEqual({
			status: "unknown",
			reason: "the relay serves no leases to read a reservation from",
		});
	});

	it("attributes nothing when jobs share the label, across every page of jobs", async () => {
		const jobs = Array.from({ length: 250 }, (_, index) => ({
			id: 71 + index,
			label: index === 0 || index === 249 ? "hobo" : "other",
		}));
		const shared = await receiptOf(
			await receiptApi(FLEET, {
				insights: await runHistory(jobs),
				leases: [lease({})],
			}),
		);
		expect(shared.receipt.run).toMatchObject({
			reason: expect.stringContaining("share the label hobo"),
		});
		expect(
			shared.asked.filter((path) => path.includes("cursor=200")).length,
		).toBeGreaterThan(0);
	});

	it("keeps the decisions when an attempt has more jobs than the relay lets it read", async () => {
		const long = await receiptOf(
			await receiptApi(FLEET, {
				insights: await runHistory(
					Array.from({ length: 1100 }, (_, index) => ({
						id: 71 + index,
						label: "other",
					})),
				),
			}),
		);
		expect(long.receipt.decision.runner).toBe("hobo");
		expect(long.receipt.run).toMatchObject({
			status: "unknown",
			reason: expect.stringContaining("more than the 1000 jobs"),
		});
	});

	it("trusts a label in a journal cut short only when the whole attempt was read", async () => {
		const start = NOW - DAY;
		const receiptWith = async (oldestReadMs: number) => {
			const events = [
				decided({ atMs: start + 5_000, jobId: "j1", ...FLEET }),
				...Array.from({ length: 999 }, (_, index) =>
					decided({
						atMs: oldestReadMs + index * 20,
						jobId: `read-${index}`,
						runId: 2,
					}),
				),
				...Array.from({ length: 100 }, (_, index) =>
					decided({
						atMs: start - DAY - index,
						jobId: `unread-${index}`,
						runId: 3,
					}),
				),
			];
			const result = await runJson(
				await receiptApi(FLEET, {
					journal: await journalOf(events),
					insights: await runHistory([
						{ id: 71, label: "hobo", queuedAtMs: start + 6_000 },
					]),
				}),
				["--run", "1"],
			);
			expect(result.envelope.data.truncated).toBe(true);
			expect(result.envelope.message).toContain(
				"an older run is not shown, so narrow with --repo.",
			);
			return result.envelope.data.receipts[0].run;
		};
		expect(await receiptWith(start - 1_000)).toMatchObject({
			status: "finished",
			jobId: 71,
		});
		expect(await receiptWith(start + 1_000)).toMatchObject({
			status: "unknown",
			reason: expect.stringContaining("read only in part"),
		});
	});

	it("does not attribute a job two decisions could have routed, even when a filter hides one", async () => {
		const journal = await journalOf([
			decided({ atMs: NOW - DAY, jobId: "j1", ...FLEET }),
			decided({ atMs: NOW - DAY - 1, jobId: "j3", ...FLEET }),
		]);
		const result = await runJson(
			await receiptApi(FLEET, { journal, leases: [lease({})] }),
			["--run", "1/1", "--limit", "1"],
		);
		expect(result.envelope.data.receipts).toHaveLength(1);
		expect(result.envelope.data.receipts[0].run.reason).toContain(
			"share the label",
		);
		const early = await journalOf([
			decided({ atMs: NOW - DAY, jobId: "j1", ...FLEET }),
			decided({ atMs: NOW - DAY - 5 * 3_600_000, jobId: "j3", ...FLEET }),
		]);
		const since = await runJson(
			await receiptApi(FLEET, { journal: early, leases: [lease({})] }),
			["--run", "1", "--since", "25h"],
		);
		expect(since.envelope.data.receipts).toHaveLength(1);
		expect(since.envelope.data.receipts[0].run.reason).toContain(
			"share the label",
		);
	});

	it("reads a relay that has added fields to its records", async () => {
		const readApi = await receiptApi(FLEET, { leases: [lease({})] });
		const relay = fakeReadApiFetch(readApi);
		const newer: typeof fetch = async (input, init) => {
			const response = await relay(input, init);
			const body = await response.text();
			return new Response(
				body
					.replace('"leases":[{', '"leases":[{"addedLater":1,')
					.replace('"jobs":[{', '"jobs":[{"addedLater":1,'),
				response,
			);
		};
		const cli = createHoboCli({
			commands: {
				ci: createCiCommand({
					env: { HOBO_HOME: EMPTY_HOBO_HOME, ...RELAY_ENV },
					ownerCredentials: fakeOwnerCredentials(FAKE_OWNER_STORE),
					now: () => NOW,
					fetch: newer,
					commands: [CI_ACTIVITY_COMMAND],
				}),
			},
		});
		const result = await cli.run(["ci", "activity", "--run", "1", "--json"], {
			cwd: tmpdir(),
		});
		expect(result.exitCode, result.stdout).toBe(0);
		expect(JSON.parse(result.stdout).data.receipts[0]).toMatchObject({
			run: { status: "finished" },
			reservation: { status: "recorded" },
		});
	});

	it("reads nothing more when no job matches, and adds no receipts without --run", async () => {
		const readApi = await receiptApi(FLEET);
		const none = await runJson(readApi, ["--run", "404"]);
		expect(none.exitCode).toBe(0);
		expect(none.envelope.data.receipts).toEqual([]);
		expect(none.envelope.message).toContain("run 404 of");
		const plain = await runJson(readApi, []);
		expect(plain.envelope.data).not.toHaveProperty("receipts");
		expect(
			readApi.asked.every((path) =>
				path.startsWith("/ci/accounts/self/routes"),
			),
		).toBe(true);
	});

	it("refuses a run it cannot read before asking the relay", async () => {
		const readApi = await receiptApi(FLEET);
		for (const value of ["0", "abc", "1/0", "1/2/3", "-5", "1.5", ""]) {
			const result = await run(readApi, [`--run=${value}`]);
			expect(result.exitCode, value).not.toBe(0);
			expect(result.output).toContain("--run takes a run id");
		}
		expect(readApi.asked).toEqual([]);
		expect(parseRun("9999999999999999")).toBeUndefined();
		expect(parseRun("12/3")).toEqual({ runId: 12, runAttempt: 3 });
	});
});

describe("activity helpers", () => {
	it("reads relative and absolute start times", () => {
		expect(parseSince("90d", NOW)).toBe(NOW - 90 * DAY);
		expect(parseSince("12h", NOW)).toBe(NOW - 12 * 3_600_000);
		expect(parseSince("30m", NOW)).toBe(NOW - 30 * 60_000);
		expect(parseSince("2025-11-01", NOW)).toBe(Date.parse("2025-11-01"));
		expect(parseSince("soon", NOW)).toBeUndefined();
	});

	it("round-trips a page cursor", () => {
		const cursor = { atMs: NOW, key: "octo/app#1#1#route" };
		expect(decodeActivityCursor(encodeActivityCursor(cursor))).toEqual(cursor);
		expect(decodeActivityCursor("nope")).toBeUndefined();
	});
});
