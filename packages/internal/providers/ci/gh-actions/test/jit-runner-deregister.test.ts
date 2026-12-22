import { describe, expect, it } from "vitest";
import {
	deregisterGithubRunner,
	oneJobRunnerOutcome,
} from "../src/jit-runner-deregister.js";
import {
	GithubSimulator,
	simulatorTransport,
} from "../src/testing/github-simulator/index.js";

const REPO = "octo/app";

describe("deregistering a GitHub runner", () => {
	it("counts only GitHub's documented 204 as removed, and a 404 as unknown", async () => {
		const sim = new GithubSimulator();
		const github = simulatorTransport(sim);
		const runner = sim.registerRunner({
			name: "hobo-runner",
			labels: ["hobo"],
			repository: REPO,
		});
		expect(await deregisterGithubRunner(github, 1, REPO, runner.id)).toEqual({
			kind: "revoked",
			id: String(runner.id),
		});
		expect(
			await deregisterGithubRunner(github, 1, REPO, runner.id),
		).toMatchObject({
			kind: "unknown",
			reason: expect.stringContaining("provider answered 404"),
		});
	});

	it("is unknown when GitHub cannot be reached or no runner id was issued", async () => {
		const unreachable = {
			async request(): Promise<Response> {
				throw new Error("connection reset");
			},
		};
		expect(await deregisterGithubRunner(unreachable, 1, REPO, 7)).toEqual({
			kind: "unknown",
			reason: "deleting runner 7 failed: connection reset",
		});
		expect((await deregisterGithubRunner(unreachable, 1, REPO, 0)).kind).toBe(
			"unknown",
		);
	});

	it("takes a 404 as gone only from a job GitHub reports completed on that one-job runner", async () => {
		const sim = new GithubSimulator();
		const missing = await deregisterGithubRunner(
			simulatorTransport(sim),
			1,
			REPO,
			42,
		);
		expect(
			oneJobRunnerOutcome(missing, 42, {
				id: 9,
				status: "completed",
				runner_id: 42,
			}),
		).toMatchObject({ kind: "already-gone", id: "42" });
		for (const job of [
			{ id: 9, status: "in_progress", runner_id: 42 },
			{ id: 9, status: "completed", runner_id: 43 },
			{ id: 9, status: "completed", runner_id: null },
		])
			expect(oneJobRunnerOutcome(missing, 42, job).kind).toBe("unknown");
	});
});
