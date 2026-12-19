import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testConfig } from "../../../../ci/agent/test/fixtures/config.js";
import { takeBoth } from "../../../../ci/agent/test/fixtures/engine.js";
import {
	createRepositories,
	type Repositories,
} from "../../../../ci/agent/test/fixtures/repository.js";
import {
	COMMENT_MUTATION,
	createGithubGraphql,
	githubDefaultBranch,
	SNAPSHOT_QUERY,
} from "../src/github-queue.js";
import {
	createEvidenceScheduler,
	createRelayAgent,
	reportLogEntries,
} from "../src/relay.js";
import {
	commitAtRecordedDates,
	GITHUB_STATES,
	githubInState,
	RECORDED_COMMITS,
	RECORDED_INSTALLATION_TOKEN,
	sentOperations,
	trackGithubWorlds,
} from "./support/pact-github-relay.js";

const BASE = "one\ntwo\nthree\n";
const installationToken = async (installationId: number) =>
	`token-for-${installationId}`;

describe("relay agent (real git, GraphQL replayed from the GitHub pact)", () => {
	commitAtRecordedDates();
	const github = trackGithubWorlds();
	let repos: Repositories;
	let state: string;
	beforeEach(() => {
		repos = createRepositories();
		expect(repos.seed({ "a.txt": BASE })).toBe(RECORDED_COMMITS.seed);
		state = mkdtempSync(join(tmpdir(), "hobo-ci-agent-state-"));
	});
	afterEach(() => {
		repos.cleanup();
		rmSync(state, { recursive: true, force: true });
	});

	it("independently pauses apply and runs only the granted evidence schedule", async () => {
		const paths: string[] = [];
		const agent = createRelayAgent({
			config: testConfig("apply"),
			connections: async () => [{ repository: "acme/app", installationId: 24 }],
			token: async () => {
				throw new Error("no queue credentials");
			},
			stateDirectory: state,
			engines: [],
			evidence: createEvidenceScheduler({
				queueEnabled: () => false,
				read: async (_, path) => {
					paths.push(path);
					return [];
				},
				schedules: {
					review: {
						enabled: () => true,
						intervalMs: 10000,
						run: async () => {},
					},
				},
			}),
		});
		try {
			expect(await agent.pass()).toEqual([]);
			expect(paths).toEqual([
				"/repos/acme/app/pulls?state=open&sort=created&direction=asc&per_page=5&page=1",
			]);
		} finally {
			agent.close();
		}
	});
	/** Real git, with the auth header of each remote command written to a log. */
	function loggingGit() {
		const log = join(state, "git-auth.log");
		const script = join(state, "git-logged");
		// Ask git itself which header it resolved for the remote, per command.
		writeFileSync(
			script,
			[
				"#!/bin/sh",
				'for arg in "$@"; do case "$arg" in fetch|push|merge-tree|commit-tree)',
				`  printf '%s %s\\n' "$arg" "$(git config --get-all http.https://github.com/.extraheader || echo none)" >> "${log}";;`,
				"esac; done",
				'exec git "$@"',
				"",
			].join("\n"),
		);
		chmodSync(script, 0o755);
		return {
			script,
			lines: () => readFileSync(log, "utf8").trim().split("\n"),
		};
	}

	it("runs an agent per connection, authenticates git per call, and keeps its journal on disk", async () => {
		const head = repos.commit("pr-1", {
			"a.txt": BASE.replace("two", "TWO from 1"),
		});
		expect(head).toBe(RECORDED_COMMITS.pr1);
		repos.pull(1, "pr-1");
		expect(
			repos.commit("main", { "a.txt": BASE.replace("two", "TWO from main") }),
		).toBe(RECORDED_COMMITS.movedMain);
		const world = github(GITHUB_STATES.waiting);
		const comments = () =>
			sentOperations(world).filter(
				(operation) => operation.query === COMMENT_MUTATION,
			);
		const git = loggingGit();
		const engine = takeBoth();
		const start = (minted: string[]) =>
			createRelayAgent({
				config: testConfig("suggest"),
				connections: async () => [
					{ installationId: 42, repository: "hobo-labs/hobo" },
				],
				token: async (installationId) => {
					minted.push(`token-for-${installationId}`);
					return `token-for-${installationId}`;
				},
				stateDirectory: state,
				engines: [engine],
				fetch: world.fetchImpl,
				git: git.script,
				remoteUrl: () => repos.remote,
				now: () => "2026-11-10T12:00:00.000Z",
			});
		const minted: string[] = [];
		const agent = start(minted);
		expect(agent.intervalMs).toBe(60_000);
		const [report] = await agent.pass();

		expect(report?.resolutions[0]?.commitSha).toBe(RECORDED_COMMITS.resolution);
		const ref = `refs/heads/hobo-agent/resolve/1-${head.slice(0, 8)}`;
		expect(repos.remoteRef(ref)).toBe(report?.resolutions[0]?.commitSha);
		expect(repos.remoteFile(ref, "a.txt")).toBe(
			"one\nTWO from 1\nTWO from main\nthree\n",
		);
		expect(comments()).toHaveLength(1);
		expect(comments()[0]?.variables.subject).toBe("PR_1");
		// Every GraphQL call and every remote git command carried a fresh installation token.
		expect(
			new Set(
				sentOperations(world).map((operation) => operation.authorization),
			),
		).toEqual(new Set([`Bearer ${RECORDED_INSTALLATION_TOKEN}`]));
		const header = `AUTHORIZATION: basic ${Buffer.from("x-access-token:token-for-42").toString("base64")}`;
		const lines = git.lines();
		expect(lines.filter((line) => line.startsWith("fetch "))).toEqual([
			`fetch ${header}`,
		]);
		expect(lines.filter((line) => line.startsWith("push "))).toEqual([
			`push ${header}`,
		]);
		// Local commands get no credential, and none is stored in the clone.
		expect(lines.some((line) => line === "merge-tree none")).toBe(true);
		expect(lines.some((line) => line === "commit-tree none")).toBe(true);
		const clone = join(state, "repositories", "hobo-labs__hobo.git");
		expect(readFileSync(join(clone, "config"), "utf8")).not.toMatch(
			/token-for|extraheader/i,
		);
		agent.close();

		// A restart reads the same journal: nothing is attempted or published twice.
		expect(existsSync(join(state, "agent.sqlite"))).toBe(true);
		const restarted = start([]);
		expect((await restarted.pass())[0]?.resolutions).toEqual([]);
		expect(engine.requests).toHaveLength(1);
		expect(comments()).toHaveLength(1);
		expect(
			(await restarted.journal.events()).map((event) => event.type),
		).toEqual([
			"ci.agent.PlanProposed",
			"ci.agent.ResolutionSettled",
			"ci.agent.ResolutionPublished",
		]);
		restarted.close();
	});

	it("follows a renamed default branch on the next pass", async () => {
		const before = github(GITHUB_STATES.idle);
		const after = github(GITHUB_STATES.renamed);
		let serving = before;
		repos.git(
			repos.remote,
			"update-ref",
			"refs/heads/trunk",
			repos.remoteRef("refs/heads/main"),
		);
		const agent = createRelayAgent({
			config: testConfig("observe"),
			connections: async () => [
				{ installationId: 42, repository: "hobo-labs/hobo" },
			],
			token: installationToken,
			stateDirectory: state,
			engines: [takeBoth()],
			fetch: (input, init) => serving.fetchImpl(input, init),
			remoteUrl: () => repos.remote,
		});
		await agent.pass();
		serving = after;
		await agent.pass();
		expect(
			[before, after].flatMap((world) =>
				sentOperations(world)
					.filter((operation) => operation.query === SNAPSHOT_QUERY)
					.map((operation) => operation.variables.branch),
			),
		).toEqual(["main", "trunk"]);
		agent.close();
	});

	it("finishes a clone setup that was cut short", async () => {
		// A bare repository without its remote, as a crash between the two steps leaves it.
		repos.git(
			state,
			"init",
			"--quiet",
			"--bare",
			join(state, "repositories", "hobo-labs__hobo.git"),
		);
		const world = github(GITHUB_STATES.idle);
		const agent = createRelayAgent({
			config: testConfig("observe"),
			connections: async () => [
				{ installationId: 42, repository: "hobo-labs/hobo" },
			],
			token: installationToken,
			stateDirectory: state,
			engines: [takeBoth()],
			fetch: world.fetchImpl,
			remoteUrl: () => repos.remote,
		});
		await expect(agent.pass()).resolves.toHaveLength(1);
		expect(
			repos.git(
				join(state, "repositories", "hobo-labs__hobo.git"),
				"config",
				"remote.origin.url",
			),
		).toBe(repos.remote);
		agent.close();
	});

	it("keeps going when one repository fails, then reports the pass as failed", async () => {
		const world = github(GITHUB_STATES.idle);
		const visited: string[] = [];
		const agent = createRelayAgent({
			config: testConfig("observe"),
			connections: async () => [
				{ installationId: 1, repository: "../escape/attempt" },
				{ installationId: 42, repository: "hobo-labs/hobo" },
			],
			token: async (installationId) => {
				visited.push(String(installationId));
				return installationToken(installationId);
			},
			stateDirectory: state,
			engines: [takeBoth()],
			fetch: world.fetchImpl,
			remoteUrl: () => repos.remote,
		});
		await expect(agent.pass()).rejects.toThrow(
			"CI agent failed for 1 repositories",
		);
		// The malformed name never reached git or the network; the valid one was served.
		expect(new Set(visited)).toEqual(new Set(["42"]));
		expect(existsSync(join(state, "repositories", "hobo-labs__hobo.git"))).toBe(
			true,
		);
		expect(existsSync(join(state, "escape"))).toBe(false);
		agent.close();
	});
});

describe("the GitHub pact the relay agent replays", () => {
	it("reports a request sent with a token or repository it does not record", async () => {
		const world = githubInState(GITHUB_STATES.idle);
		await githubDefaultBranch(
			createGithubGraphql({
				token: async () => "token-for-7",
				fetch: world.fetchImpl,
			}),
			"hobo-labs/hobo",
		);
		await githubDefaultBranch(
			createGithubGraphql({
				token: async () => RECORDED_INSTALLATION_TOKEN,
				fetch: world.fetchImpl,
			}),
			"hobo-labs/elsewhere",
		);
		expect(
			world.fidelityViolations().map((violation) => violation.kind),
		).toEqual(["header-mismatch", "body-mismatch"]);
	});
});

describe("what an operator sees of a pass", () => {
	it("logs a summary and each engine failure, with no repository or model text", () => {
		expect(
			reportLogEntries({
				plan: undefined,
				resolutions: [],
				enqueued: [3],
				rollupRef: undefined,
				applyWithheld: false,
				ejected: [],
				failures: 1,
				engineFailures: [{ engineId: "gateway", reason: "http", status: 402 }],
			}),
		).toEqual([
			{
				event: "agent.pass",
				resolutions: 0,
				enqueued: 1,
				ejected: 0,
				failures: 1,
			},
			{
				event: "agent.engine_failed",
				engine: "gateway",
				reason: "http",
				status: 402,
			},
		]);
	});
});
