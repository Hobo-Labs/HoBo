import { generateKeyPairSync } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import {
	createGithubAppTransport,
	githubApiUrl,
	githubContentsPath,
} from "../src/github.js";
import {
	GithubCiFile,
	GithubCiOrderSource,
} from "../src/relay-answer/ci-file.js";
import { createGithubCiProjectFetcher } from "../src/webhook-ingress.js";
import { loadPackagePact, pactWorlds } from "./support/pact-world.js";

const github = loadPackagePact("relay-answer.pact.json");
const recorded = {
	...github,
	interactions: [
		...loadPackagePact("github-app-boundary.pact.json")
			.interactions.filter(({ response }) => response.status === 201)
			.slice(0, 1)
			.map(({ request, ...exchange }) => ({
				...exchange,
				request: { method: request.method, path: request.path },
			})),
		...github.interactions,
		...loadPackagePact("relay-checks.pact.json").interactions,
	],
};
const worlds = pactWorlds();
const { privateKey } = generateKeyPairSync("rsa", {
	modulusLength: 2048,
	privateKeyEncoding: { type: "pkcs8", format: "pem" },
	publicKeyEncoding: { type: "spki", format: "pem" },
});

function appTransport() {
	return createGithubAppTransport({
		appId: "1",
		privateKey,
		fetch: worlds.open(recorded).fetchImpl,
	});
}

afterEach(() => worlds.assertHonoured());

describe("reading a committed file through the GitHub App transport", () => {
	it("reads the committed runner order", async () => {
		const lookup = await new GithubCiOrderSource(
			new GithubCiFile(appTransport(), 42),
		).order("octo/app", "refs/heads/main");
		expect(lookup.problem).toBe("");
		expect(lookup.order.steps.map((step) => step.key)).toEqual(["github"]);
	});

	it("reads the project configuration at a ref", async () => {
		await expect(
			createGithubCiProjectFetcher(appTransport(), 42).readProjectJson(
				"octo/app",
				"main",
				".hobo/ci.json",
			),
		).resolves.toContain('"relayJobs":{"answer":true}');
	});

	it("escapes a name inside its segment and still refuses to leave the repository", () => {
		expect(githubContentsPath("octo/app", "docs/a b#1.md")).toBe(
			"/repos/octo/app/contents/docs/a%20b%231.md",
		);
		expect(() =>
			githubApiUrl(githubContentsPath("octo/app", "../../secrets")),
		).toThrow("invalid GitHub API path");
	});
});
