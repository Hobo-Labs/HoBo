import { Buffer } from "node:buffer";
import { createPublicKey, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { create } from "@bufbuild/protobuf";
import { RelayJobAnswerSchema } from "@hobo/ci-core";
import { verifyJws } from "@hobo/fleet-core/keys";
import type { PactLifecycle, PactWorld } from "@hobo/testing-core";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { GithubRunnerServiceClient } from "../src/runner-protocol/client.js";
import { FakeGithubRunnerService } from "../src/runner-protocol/fake-service.js";
import {
	jitSigningKey,
	parseJitConfig,
} from "../src/runner-protocol/jit-config.js";
import {
	loadPackagePact,
	pactWorlds,
	requestLine,
} from "./support/pact-world.js";

const PACT_FILE = "github-runner-service.pact.json";
const pact = loadPackagePact(PACT_FILE);
const sources = z
	.object({
		interactions: z.array(
			z.object({ description: z.string(), source: z.string() }),
		),
	})
	.parse(
		JSON.parse(
			readFileSync(
				new URL(`../contracts/${PACT_FILE}`, import.meta.url),
				"utf8",
			),
		),
	).interactions;

const CLIENT_ID = "00000000-0000-4000-8000-0000000000c1";
const TOKEN_PATH = "/_apis/oauth2/token/";
const ASSERTION_FIELD = "&client_assertion=";
const HOST_OF_PATH = (path: string) =>
	path.startsWith(TOKEN_PATH)
		? "vstoken.actions.githubusercontent.com"
		: path.startsWith("/42/")
			? "run-actions-3-azure-eastus.actions.githubusercontent.com"
			: "broker.actions.githubusercontent.com";

const MESSAGE_POLL = requestLine(
	pact.interactions.find(
		(interaction) =>
			interaction.description ===
			"long-poll the broker and receive a job offer",
	)?.request ?? { method: "GET", path: "/message" },
);

const ONE_OFFER: PactLifecycle = {
	initial: "job offered",
	created: "offer taken",
	creates: [],
	answers: {
		"offer taken": {
			[MESSAGE_POLL]: "long-poll the broker and receive nothing",
		},
	},
	transitions: { [MESSAGE_POLL]: "offer taken" },
};

const recordedTokenBody = String(
	pact.interactions.find((interaction) =>
		interaction.request.path.startsWith(TOKEN_PATH),
	)?.request.body,
);

function expectSignedAssertion(
	assertion: string,
	signer: KeyObject,
	audience: string,
): void {
	const [header, payload] = assertion.split(".");
	const { kty = "", n = "", e = "" } = signer.export({ format: "jwk" });
	expect(
		verifyJws(assertion, { keys: [{ kty, n, e }] }, { algorithms: ["RS256"] })
			.ok,
	).toBe(true);
	expect(JSON.parse(Buffer.from(header ?? "", "base64url").toString())).toEqual(
		{
			alg: "RS256",
			typ: "JWT",
		},
	);
	expect(
		JSON.parse(Buffer.from(payload ?? "", "base64url").toString()),
	).toMatchObject({ iss: CLIENT_ID, sub: CLIENT_ID, aud: audience });
}

function runnerServiceFetch(world: PactWorld, signer: KeyObject): typeof fetch {
	return async (input, init) => {
		const url = new URL(String(input));
		expect(init?.redirect).toBe("error");
		expect(url.hostname, url.pathname).toBe(HOST_OF_PATH(url.pathname));
		const sent = z.string().safeParse(init?.body);
		if (!url.pathname.startsWith(TOKEN_PATH) || !sent.success)
			return world.fetchImpl(input, init);
		const body = sent.data;
		const assertion = new URLSearchParams(body).get("client_assertion") ?? "";
		expectSignedAssertion(assertion, signer, url.href);
		const sentAssertion = `${ASSERTION_FIELD}${assertion}`;
		expect(body.endsWith(sentAssertion)).toBe(true);
		const recordedAssertion = recordedTokenBody.slice(
			recordedTokenBody.indexOf(ASSERTION_FIELD),
		);
		return world.fetchImpl(input, {
			...init,
			body: `${body.slice(0, -sentAssertion.length)}${recordedAssertion}`,
		});
	};
}

const worlds = pactWorlds();
afterEach(() => worlds.assertHonoured());

it("executes every interaction of the GitHub runner service pact in order", async () => {
	const jit = parseJitConfig(
		new FakeGithubRunnerService().jitConfig("hobo-relay-pact", CLIENT_ID),
		{ runnerName: "hobo-relay-pact" },
	);
	const signer = createPublicKey(jitSigningKey(jit.rsaParameters));
	const world = worlds.open(pact, ONE_OFFER);
	const client = new GithubRunnerServiceClient({
		relayJobs: { answer: true, label: "hobo-relay" },
		fetch: runnerServiceFetch(world, signer),
	});
	const session = await client.open(jit);
	const message = await session.nextJob(0);
	expect(message).toMatchObject({
		jobId: "44444444-4444-4444-8444-444444444444",
		planId: "22222222-2222-4222-8222-222222222222",
		repository: "octo/app",
		runId: 9001,
		runAttempt: 1,
		job: "title",
		event: "pull_request",
		actorId: "42",
		triggeringActorId: "43",
		private: true,
		fork: false,
		workflowRef: "octo/app/.github/workflows/ci.yml@refs/pull/7/merge",
	});
	expect(message?.inputs).toEqual([]);
	expect(
		message?.steps.map((step) => [
			step.uses,
			step.inputs.map((input) => [input.name, input.value]),
		]),
	).toEqual([["hobo-labs/hobo/checks/pr-title@v1", [["types", "feat,fix"]]]]);
	await session.complete(
		create(RelayJobAnswerSchema, {
			jobId: "44444444-4444-4444-8444-444444444444",
			planId: "22222222-2222-4222-8222-222222222222",
			conclusion: "succeeded",
			annotations: [{ level: "notice", message: "the title is a feat" }],
		}),
	);
	expect(await session.nextJob(0)).toBeUndefined();
	await session.close();
	expect(world.calls.map(requestLine)).toEqual(
		pact.interactions.map((interaction) => requestLine(interaction.request)),
	);
	for (const interaction of sources)
		expect(interaction.source, interaction.description).not.toBe("");
});
