import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PactV3 } from "@pact-foundation/pact";
import { expect, it } from "vitest";
import { runCiVerifyRunner } from "../../src/ci-verify-runner.js";
import { githubProof, relayProof } from "../support/ci-runner-evidence.js";
import {
	FAKE_INSTALLATION_TOKEN,
	installationCredentials,
} from "../support/github-app-fake.js";

function provider(dir: string, proof: typeof relayProof, token: string) {
	const pact = new PactV3({
		dir,
		consumer: "HoboCiVerifyRunner",
		provider: proof.provider,
		logLevel: "error",
	});
	for (const { description, request, response } of proof.interactions) {
		const target = new URL(request.path, "https://example.invalid");
		pact
			.uponReceiving(description)
			.withRequest({
				method: request.method,
				path: target.pathname,
				query: Object.fromEntries(target.searchParams),
				headers: { Authorization: `Bearer ${token}` },
			})
			.willRespondWith({
				status: response.status,
				headers: { "Content-Type": "application/json" },
				body: response.body,
			});
	}
	return pact;
}

it("uses the relay account for settlement and GitHub App for both attempts and runner removal", async () => {
	const dir = await mkdtemp(join(tmpdir(), "ci-verify-runner-pacts-"));
	try {
		const relay = provider(dir, relayProof, "cli-test-token");
		const github = provider(dir, githubProof, FAKE_INSTALLATION_TOKEN);
		await relay.executeTest(async (account) =>
			github.executeTest(async (api) => {
				const origins = new Map([
					["https://relay.example", account.url],
					["https://api.github.com", api.url],
				]);
				const result = await runCiVerifyRunner({
					repository: "example/project",
					credentials: installationCredentials(),
					execution: {
						leaseId: "c1db29f5-3618-48a7-a243-e24afbbddcce",
						origin: "https://relay.example",
						credential: "cli-test-token",
					},
					fetch: async (input, init) => {
						const request = new Request(input, init);
						const url = new URL(request.url);
						const host = origins.get(url.origin);
						if (!host || request.redirect !== "error")
							throw new Error(
								"Unexpected proof destination or redirect policy",
							);
						const address = host + url.pathname + url.search;
						const reply = await fetch(address, {
							method: request.method,
							headers: request.headers,
							redirect: request.redirect,
						});
						if (reply.redirected || reply.url !== address)
							throw new Error("Pact reply changed origin");
						return new Response(reply.body, reply);
					},
				});
				expect(result).toMatchObject({
					ok: true,
					data: {
						provider: "jog",
						runnerRemoved: true,
						jobId: 205,
						runnerId: 510,
						runAttempt: 2,
						liveWorkflowExecutionProven: true,
					},
				});
			}),
		);
		expect(await readdir(dir)).toHaveLength(2);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}, 60000);
