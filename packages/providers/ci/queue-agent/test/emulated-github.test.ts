import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGithubAppTransport } from "@hobo/ci-gh-actions/cli-serve";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { scriptedEngine } from "../../../../ci/agent/test/fixtures/engine.js";
import { parseAgentConfig } from "../src/config.js";
import { startAgentDaemonFromEnvironment } from "../src/daemon-main.js";
import { createRelayAgent } from "../src/relay.js";
import {
	type EmulatedGithub,
	startEmulatedGithub,
} from "./support/emulated-github.js";

const BASE = "one\ntwo\nthree\nfour\nfive\n";
const QUEUE_LABEL = "hobo-queue";

describe("the agent against an emulated GitHub", { timeout: 120_000 }, () => {
	let github: EmulatedGithub;
	let state: string;
	beforeEach(async () => {
		github = await startEmulatedGithub({ owner: "hobo-labs", name: "hobo" });
		state = mkdtempSync(join(tmpdir(), "hobo-emulated-agent-"));
		github.commit("main", { "a.txt": BASE, "b.txt": "b\n" });
		await github.syncGitToGithub();
	});
	afterEach(async () => {
		await github.close();
		rmSync(state, { recursive: true, force: true });
	});

	const appTransport = () =>
		createGithubAppTransport({
			appId: github.appId,
			privateKey: github.privateKey,
			fetch: github.fetch,
		});

	async function labelledPullRequest(
		branch: string,
		files: Record<string, string>,
	) {
		github.commit(branch, files, "main");
		const number = await github.openPullRequest(branch);
		await github.label(number, QUEUE_LABEL);
		return number;
	}

	it("daemon: finds the App installation, mints its token, and enqueues clean work in label order", async () => {
		const first = await labelledPullRequest("pr-c", { "c.txt": "c\n" });
		const second = await labelledPullRequest("pr-d", { "d.txt": "d\n" });
		await github.requireStatusChecks("main", ["test"]);
		const config = join(state, "ci.json");
		writeFileSync(
			config,
			JSON.stringify({
				agent: {
					mode: "apply",
					engines: [{ id: "m", kind: "gateway", model: "openai/gpt-5.1" }],
				},
			}),
		);
		const logs: Record<string, string | number>[] = [];
		const daemon = await startAgentDaemonFromEnvironment(
			{
				HOBO_CI_AGENT_CONFIG: config,
				HOBO_CI_AGENT_DIR: join(state, "agent"),
				HOBO_CI_AGENT_REPOSITORIES: github.repository,
			},
			{
				github: appTransport(),
				fetch: github.fetch,
				remoteUrl: () => github.remote,
				log: (entry) => logs.push({ ...entry }),
			},
		);
		try {
			const [report] = await daemon.once();
			expect(report?.enqueued).toEqual([first, second]);
			expect(github.mergeQueue.map((entry) => entry.number)).toEqual([
				first,
				second,
			]);
			expect(github.mergeQueue.map((entry) => entry.headSha)).toEqual([
				github.branchSha("pr-c"),
				github.branchSha("pr-d"),
			]);
			const [again] = await daemon.once();
			expect(again?.enqueued).toEqual([]);
			expect(github.mergeQueue).toHaveLength(2);
			expect(new Set(github.graphqlRequests)).toEqual(
				new Set([
					"HoboAgentDefaultBranch",
					"HoboAgentQueue",
					"HoboAgentBaseProtection",
					"HoboAgentEnqueue",
				]),
			);
			expect(
				logs.filter((entry) => entry.event === "agent.installation_missing"),
			).toEqual([]);
		} finally {
			await daemon.stop();
		}
	});

	it("relay agent: resolves a base conflict on the branch, repairs from check annotations, then enqueues", async () => {
		const number = await labelledPullRequest("pr-a", {
			"a.txt": BASE.replace("two", "TWO from the pull request"),
		});
		github.commit("main", { "a.txt": BASE.replace("two", "TWO from main") });
		await github.requireStatusChecks("main", ["test"]);
		const engine = scriptedEngine((request) =>
			request.regions.map((region) => ({
				id: region.id,
				resolution: request.previous
					? "TWO from main and the pull request\n"
					: region.ours + region.theirs,
				confidence: 0.95,
			})),
		);
		const transport = appTransport();
		const agent = createRelayAgent({
			config: parseAgentConfig(
				JSON.stringify({
					mode: "apply",
					engines: [{ id: "m", kind: "gateway", model: "openai/gpt-5.1" }],
				}),
			),
			connections: async () => [
				{
					repository: github.repository,
					installationId: github.installationId,
				},
			],
			token: (installation) => transport.installationToken(installation),
			stateDirectory: join(state, "agent"),
			engines: [engine],
			fetch: github.fetch,
			remoteUrl: () => github.remote,
		});
		try {
			const [resolved] = await agent.pass();
			const resolution = resolved?.resolutions[0]?.commitSha ?? "";
			expect(github.branchSha("pr-a")).toBe(resolution);
			expect(resolved?.enqueued).toEqual([]);
			const [comment] = await github.comments(number);
			expect(comment?.user.login).toBe("hobo-ci[bot]");
			expect(comment?.body).toContain(resolution);

			await github.completeCheck(resolution, "failure", {
				title: "1 failing test",
				summary: "vitest exited 1",
				annotations: [
					{ path: "a.txt", line: 2, message: "expected one line two" },
				],
			});
			const [repaired] = await agent.pass();
			expect(engine.requests[1]?.previous?.checkFailures).toContain(
				"a.txt:2 expected one line two",
			);
			const repair = repaired?.resolutions[0]?.commitSha ?? "";
			expect(github.branchSha("pr-a")).toBe(repair);
			expect(github.mergeQueue).toEqual([]);

			await github.completeCheck(repair, "success", {
				title: "passed",
				summary: "ok",
			});
			const [enqueued] = await agent.pass();
			expect(enqueued?.enqueued).toEqual([number]);
			expect(github.mergeQueue).toMatchObject([{ number, headSha: repair }]);
			expect(await github.comments(number)).toHaveLength(2);
		} finally {
			agent.close();
		}
	});

	it("relay agent: without required checks, only suggests, on a branch of its own", async () => {
		const number = await labelledPullRequest("pr-b", {
			"a.txt": BASE.replace("two", "TWO from the pull request"),
		});
		github.commit("main", { "a.txt": BASE.replace("two", "TWO from main") });
		const head = github.branchSha("pr-b");
		const transport = appTransport();
		const agent = createRelayAgent({
			config: parseAgentConfig(
				JSON.stringify({
					mode: "apply",
					engines: [{ id: "m", kind: "gateway", model: "openai/gpt-5.1" }],
				}),
			),
			connections: async () => [
				{
					repository: github.repository,
					installationId: github.installationId,
				},
			],
			token: (installation) => transport.installationToken(installation),
			stateDirectory: join(state, "agent"),
			engines: [
				scriptedEngine((request) =>
					request.regions.map((region) => ({
						id: region.id,
						resolution: region.ours + region.theirs,
						confidence: 0.95,
					})),
				),
			],
			fetch: github.fetch,
			remoteUrl: () => github.remote,
		});
		try {
			const [report] = await agent.pass();
			expect(report?.applyWithheld).toBe(true);
			expect(github.branchSha("pr-b")).toBe(head);
			const candidate = `hobo-agent/resolve/${number}-${head.slice(0, 8)}`;
			await github.syncGitToGithub();
			const branch = await github.rest<{ commit: { sha: string } }>(
				"GET",
				`/repos/${github.repository}/branches/${candidate}`,
			);
			expect(branch.json.commit.sha).toBe(report?.resolutions[0]?.commitSha);
			expect(github.mergeQueue).toEqual([]);
			expect(await github.comments(number)).toHaveLength(1);
		} finally {
			agent.close();
		}
	});
});
