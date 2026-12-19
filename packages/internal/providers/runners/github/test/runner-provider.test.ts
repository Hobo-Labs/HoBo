import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { JsonValue } from "@hobo/core/json";
import fc from "fast-check";
import { describe, it } from "vitest";

import {
	createGithubActionsClient,
	createGithubRunnerProvider,
	GITHUB_API_VERSION,
	GITHUB_CREDENTIALS_MISSING,
	GithubApiError,
	type GithubFetch,
	githubAppTokenProvider,
} from "../src/index.js";

const packageRoot = dirname(fileURLToPath(import.meta.url));
const pact = JSON.parse(
	readFileSync(
		join(packageRoot, "../contracts/runner-github-boundary.pact.json"),
		"utf8",
	),
);

interface RecordedRequest {
	url: string;
	method: string;
	headers: Record<string, string>;
	body?: string;
}

function mockTransport(overrides: { conclusion?: string } = {}) {
	const requests: RecordedRequest[] = [];
	const runBody = {
		id: 4242,
		status: "completed",
		conclusion: overrides.conclusion ?? "success",
		html_url: "https://github.com/hobo-dev/hobo-jobs/actions/runs/4242",
	};
	const transport: GithubFetch = async (url, init) => {
		requests.push({
			url,
			method: init.method,
			headers: init.headers,
			...(init.body === undefined ? undefined : { body: init.body }),
		});
		if (url.includes("/dispatches")) {
			return {
				ok: true,
				status: 200,
				text: async () => "",
				json: async () => pact.interactions[0].response.body,
			};
		}
		if (url.includes("/actions/runs/4242")) {
			return {
				ok: true,
				status: 200,
				text: async () => "",
				json: async () => runBody,
			};
		}
		return {
			ok: false,
			status: 404,
			text: async () => "not found",
			json: async () => ({}),
		};
	};
	return { transport, requests };
}

function client(transport: GithubFetch) {
	return createGithubActionsClient({
		owner: "hobo-dev",
		repo: "hobo-jobs",
		token: async () => "ghs_short_lived_installation_token",
		fetch: transport,
	});
}

describe("GitHub Actions RunnerProvider (hobo:runner, replay lane)", () => {
	it("run(job) forms the pact-recorded workflow_dispatch and tracks the run to a succeeded result", async () => {
		const { transport, requests } = mockTransport();
		const provider = createGithubRunnerProvider({
			client: client(transport),
			tracking: { wait: async () => {}, intervalMs: 0 },
		});

		const result = await provider.run({
			jobId: "job-1",
			command: "pnpm test",
		});

		const dispatch = requests[0];
		assert.ok(dispatch);
		const recorded = pact.interactions[0];
		assert.ok(dispatch.url.endsWith(recorded.request.path));
		assert.equal(dispatch.method, recorded.request.method);
		assert.equal(dispatch.headers["x-github-api-version"], GITHUB_API_VERSION);
		assert.equal(dispatch.headers.accept, "application/vnd.github+json");
		assert.deepEqual(JSON.parse(dispatch.body ?? "{}"), recorded.request.body);

		assert.equal(result.status, "succeeded");
		assert.equal(result.runId, pact.interactions[1].response.body.id);
		assert.equal(result.runUrl, pact.interactions[1].response.body.html_url);
		assert.deepEqual(
			result.events.map((event) => event.type),
			["runner.JobStarted", "runner.JobSucceeded"],
		);
	});

	it("reports only the run this dispatch created, whatever earlier runs exist and however long it stays queued", async () => {
		const earlierRun = fc.record({
			status: fc.constantFrom("queued", "in_progress", "completed"),
			conclusion: fc.constantFrom(null, "success", "failure", "cancelled"),
		});
		await fc.assert(
			fc.asyncProperty(
				fc.array(earlierRun, { maxLength: 6 }),
				fc.nat({ max: 4 }),
				fc.constantFrom("success", "failure", "cancelled", "timed_out"),
				async (earlier, pendingPolls, conclusion) => {
					const dispatchedId = 1000 + earlier.length;
					const runs = new Map<number, JsonValue>(
						earlier.map((run, index) => [
							1000 + index,
							{ id: 1000 + index, ...run, html_url: "" },
						]),
					);
					const listing = { workflow_runs: [...runs.values()].reverse() };
					let polls = 0;
					const requested: string[] = [];
					const transport: GithubFetch = async (url) => {
						requested.push(url);
						const respond = (body: JsonValue) => ({
							ok: true,
							status: 200,
							text: async () => "",
							json: async () => body,
						});
						if (url.includes("/dispatches")) {
							return respond({ workflow_run_id: dispatchedId });
						}
						const run = /\/actions\/runs\/(\d+)$/u.exec(url);
						if (run !== null && Number(run[1]) === dispatchedId) {
							polls += 1;
							return respond(
								polls > pendingPolls
									? { id: dispatchedId, status: "completed", conclusion }
									: { id: dispatchedId, status: "queued", conclusion: null },
							);
						}
						if (run !== null) return respond(runs.get(Number(run[1])) ?? {});
						return respond(listing);
					};
					const provider = createGithubRunnerProvider({
						client: client(transport),
						tracking: { wait: async () => {}, intervalMs: 0 },
					});

					const result = await provider.run({ jobId: "job-5" });

					assert.equal(result.runId, dispatchedId);
					assert.equal(
						result.status,
						conclusion === "success" ? "succeeded" : "failed",
					);
					assert.deepEqual(
						requested.filter((url) => !url.includes("/dispatches")),
						Array.from(
							{ length: pendingPolls + 1 },
							() =>
								`https://api.github.com/repos/hobo-dev/hobo-jobs/actions/runs/${dispatchedId}`,
						),
					);
				},
			),
		);
	});

	it("refuses to guess a run when GitHub does not report the dispatched run id", async () => {
		const transport: GithubFetch = async (url) => ({
			ok: true,
			status: url.includes("/dispatches") ? 204 : 200,
			text: async () => "",
			json: async () =>
				url.includes("/dispatches")
					? {}
					: {
							workflow_runs: [
								{ id: 100, status: "completed", conclusion: "success" },
							],
						},
		});
		const provider = createGithubRunnerProvider({
			client: client(transport),
			tracking: { wait: async () => {}, intervalMs: 0 },
		});

		await assert.rejects(
			provider.run({ jobId: "job-6" }),
			(error: Error) =>
				error instanceof GithubApiError &&
				/workflow_run_id/.test(error.message),
		);
	});

	it("maps a failed conclusion to a failed result with a runner.JobFailed fact", async () => {
		const { transport } = mockTransport({ conclusion: "failure" });
		const provider = createGithubRunnerProvider({
			client: client(transport),
			tracking: { wait: async () => {}, intervalMs: 0 },
		});

		const result = await provider.run({ jobId: "job-2" });
		assert.equal(result.status, "failed");
		assert.equal(result.events[1]?.type, "runner.JobFailed");
	});

	it("gates on missing brokered credentials with the typed failure (no limping into 401s)", async () => {
		const { transport } = mockTransport();
		const gated = createGithubActionsClient({
			owner: "hobo-dev",
			repo: "hobo-jobs",
			token: githubAppTokenProvider(
				{
					resolve: async () => {
						throw new Error("no App installation");
					},
				},
				{ owner: "hobo-dev", repo: "hobo-jobs" },
			),
			fetch: transport,
		});
		const provider = createGithubRunnerProvider({
			client: gated,
			tracking: { wait: async () => {}, intervalMs: 0 },
		});

		await assert.rejects(
			provider.run({ jobId: "job-3" }),
			(error: { code?: string }) => error.code === GITHUB_CREDENTIALS_MISSING,
		);
	});

	it("mints the brokered token from HoBo's GitHub App for the client's repository", async () => {
		const asked: string[] = [];
		const token = githubAppTokenProvider(
			{
				resolve: async (ref, scope) => {
					asked.push(`${scope} ${ref}`);
					return { token: "synthetic-installation-token" };
				},
			},
			{ owner: "hobo-dev", repo: "hobo-jobs" },
		);
		assert.equal(await token(), "synthetic-installation-token");
		assert.deepEqual(asked, ["github.actions github-app://hobo-dev/hobo-jobs"]);
	});

	it("surfaces non-2xx GitHub responses as typed GithubApiError", async () => {
		const failing: GithubFetch = async () => ({
			ok: false,
			status: 422,
			text: async () => "workflow does not have workflow_dispatch trigger",
			json: async () => ({}),
		});
		const provider = createGithubRunnerProvider({
			client: client(failing),
			tracking: { wait: async () => {}, intervalMs: 0 },
		});

		await assert.rejects(
			provider.run({ jobId: "job-4" }),
			(error: Error) => error instanceof GithubApiError && error.status === 422,
		);
	});
});
