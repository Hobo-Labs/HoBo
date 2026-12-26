import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HttpTransport } from "@hobo/core";
import { MatchersV3, PactV4, Verifier } from "@pact-foundation/pact";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { CLAIMABLE_NEON_ORIGIN } from "../../src/claimable-client.js";
import {
	ACCESS_TOKEN,
	ASSERTION,
	clientFor,
	DATABASE_URL,
	EXPIRES_AT,
	fakeClaimableNeon,
	IDENTITY,
	type OwnerPhase,
	PROJECT_ID,
	REGISTRATION,
} from "../claimable-neon.js";

const { boolean, eachLike, integer, regex, string } = MatchersV3;
const instant = regex(
	"^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?Z$",
	EXPIRES_AT,
);
const claimPath = `/v1/projects/${PROJECT_ID}/claim`;
const bearer = { Authorization: `Bearer ${ACCESS_TOKEN}` };
const TOKEN_FORM = new URLSearchParams({
	grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
	assertion: ASSERTION,
	resource: `${CLAIMABLE_NEON_ORIGIN}/`,
}).toString();
const failure = (code: string) => ({
	error: {
		code,
		origin: string("proxy"),
		message: string("The provider's explanation."),
		retryable: boolean(false),
		request_id: string("req_synthetic"),
	},
});

let directory: string;
let pact: PactV4;
beforeAll(async () => {
	directory = await mkdtemp(join(tmpdir(), "hobo-claimable-neon-pact-"));
	pact = new PactV4({
		consumer: "hobo-data-neon",
		provider: "claimable-neon-v1",
		dir: directory,
		logLevel: "error",
	});
});
afterAll(() => rm(directory, { recursive: true, force: true }));

function transportTo(origin: string): HttpTransport {
	return async (request) => {
		const url = new URL(request.url);
		expect(url.origin).toBe(CLAIMABLE_NEON_ORIGIN);
		const response = await fetch(`${origin}${url.pathname}`, {
			method: request.method,
			headers: request.headers,
			...(request.body === undefined ? undefined : { body: request.body }),
		});
		return {
			status: response.status,
			headers: Object.fromEntries(response.headers),
			body: await response.text(),
		};
	};
}

function tokenExchange(state: string) {
	return pact
		.addInteraction()
		.given(state)
		.uponReceiving(`an identity assertion exchange for ${state}`)
		.withRequest("POST", "/v1/oauth2/token", (builder) =>
			builder
				.headers({ "Content-Type": "application/x-www-form-urlencoded" })
				.body("text/plain", Buffer.from(TOKEN_FORM))
				.matchingRules({
					body: [{ path: "$", rules: [MatchersV3.equal(TOKEN_FORM)] }],
				}),
		);
}

const exchanged = (state: string, scope: string) =>
	tokenExchange(state).willRespondWith(200, (builder) =>
		builder.jsonBody({
			access_token: string(ACCESS_TOKEN),
			token_type: "Bearer",
			expires_in: integer(900),
			scope: string(scope),
		}),
	);

it("registers a project without credentials", async () => {
	await pact
		.addInteraction()
		.given("no project")
		.uponReceiving("an anonymous registration for postgres")
		.withRequest("POST", "/v1/agent/identity", (builder) =>
			builder.headers({ "Content-Type": "application/json" }).jsonBody({
				type: "anonymous",
				capabilities: ["postgres"],
				source: "hobo-test",
			}),
		)
		.willRespondWith(201, (builder) =>
			builder.jsonBody({
				registration_id: string("reg_synthetic"),
				identity_assertion: string(ASSERTION),
				project: {
					id: string(PROJECT_ID),
					branch_id: string("br-quiet-fog-123456"),
					region_id: string("aws-us-east-2"),
					expires_at: instant,
				},
				capabilities: eachLike({
					capability: string("postgres"),
					granted: boolean(true),
					scopes: eachLike(string("postgres.read")),
				}),
			}),
		)
		.executeTest(async ({ url }) => {
			expect(
				await clientFor(transportTo(url)).register(REGISTRATION),
			).toMatchObject({
				adopted: false,
				allocation: {
					identity: IDENTITY,
					expiresAtMs: Date.parse(EXPIRES_AT),
				},
			});
		});
});

it("reads the connection string of an unclaimed project", async () => {
	exchanged("an unclaimed project", "postgres.read postgres.write");
	await pact
		.addInteraction()
		.given("an unclaimed project with a live token")
		.uponReceiving("a request for the project's credentials")
		.withRequest("GET", `/v1/projects/${PROJECT_ID}/credentials`, (builder) =>
			builder.headers(bearer),
		)
		.willRespondWith(200, (builder) =>
			builder.jsonBody({
				project_id: PROJECT_ID,
				branch_id: string("br-quiet-fog-123456"),
				database_url: regex("^postgresql://.+-pooler\\..+$", DATABASE_URL),
				expires_at: instant,
			}),
		)
		.executeTest(async ({ url }) => {
			expect(await clientFor(transportTo(url)).connection(IDENTITY)).toEqual({
				databaseUrl: DATABASE_URL,
				expiresAtMs: Date.parse(EXPIRES_AT),
			});
		});
});

it("creates a claim code for the owner", async () => {
	exchanged("an unclaimed project", "postgres.read postgres.write");
	await pact
		.addInteraction()
		.given("an unclaimed project with a live token")
		.uponReceiving("a request for a claim code")
		.withRequest("POST", claimPath, (builder) => builder.headers(bearer))
		.willRespondWith(200, (builder) =>
			builder.jsonBody({
				user_code: string("ABCD-2345"),
				verification_uri: "https://claimable.neon.tech/claim",
				verification_uri_complete: regex(
					"^https://claimable\\.neon\\.tech/claim\\?user_code=[A-Z0-9-]+$",
					"https://claimable.neon.tech/claim?user_code=ABCD-2345",
				),
				expires_in: integer(900),
				interval: integer(5),
			}),
		)
		.executeTest(async ({ url }) => {
			expect(
				await clientFor(transportTo(url)).handOver(IDENTITY),
			).toMatchObject({
				claimUrl: "https://claimable.neon.tech/claim?user_code=ABCD-2345",
				pollIntervalMs: 5_000,
			});
		});
});

it.each([
	["pending", "a transfer in progress", false],
	["accepted", "an accepted transfer", false],
	["reconciled", "a reconciled transfer", true],
] as const)("reads a claim that is %s", async (state, given, reconciled) => {
	exchanged(`${given} without a token`, "");
	await pact
		.addInteraction()
		.given(given)
		.uponReceiving(`a request for the status of ${given}`)
		.withRequest("GET", claimPath, (builder) => builder.headers(bearer))
		.willRespondWith(200, (builder) =>
			builder.jsonBody({ state, expires_at: instant, reconciled }),
		)
		.executeTest(async ({ url }) => {
			expect(await clientFor(transportTo(url)).progress(IDENTITY)).toBe(state);
		});
});

it("reads the documented error body", async () => {
	await tokenExchange("a claimed project")
		.willRespondWith(400, (builder) =>
			builder.jsonBody(failure("project_claimed")),
		)
		.executeTest(async ({ url }) => {
			await expect(
				clientFor(transportTo(url)).connection(IDENTITY),
			).rejects.toMatchObject({ code: "PROJECT_CLAIMED", retryable: false });
		});
});

it("holds the stand-in of the other tests to the same contract", async () => {
	vi.stubEnv("HTTPS_PROXY", "");
	vi.stubEnv("HTTP_PROXY", "");
	onTestFinished(() => {
		vi.unstubAllEnvs();
	});
	let world = fakeClaimableNeon();
	const server = createServer(async (request, response) => {
		let body = "";
		for await (const chunk of request) body += chunk;
		const answer = await world.http({
			url: `${CLAIMABLE_NEON_ORIGIN}${request.url}`,
			method: request.method === "POST" ? "POST" : "GET",
			headers: { authorization: request.headers.authorization ?? "" },
			body,
			timeoutMs: 1_000,
			maxResponseBytes: 65_536,
		});
		response.writeHead(answer.status, { "content-type": "application/json" });
		response.end(answer.body);
	});
	await new Promise<void>((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve()),
	);
	const inPhase = (phase: OwnerPhase, token: boolean) => async () => {
		world = fakeClaimableNeon();
		world.phase = phase;
		if (token) world.honour(ACCESS_TOKEN);
	};
	try {
		await new Verifier({
			provider: "claimable-neon-v1",
			providerBaseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
			pactUrls: [join(directory, "hobo-data-neon-claimable-neon-v1.json")],
			logLevel: "error",
			stateHandlers: {
				"no project": inPhase("unclaimed", false),
				"an unclaimed project": inPhase("unclaimed", false),
				"an unclaimed project with a live token": inPhase("unclaimed", true),
				"a transfer in progress without a token": inPhase(
					"transferring",
					false,
				),
				"a transfer in progress": inPhase("transferring", true),
				"an accepted transfer without a token": inPhase("accepted", false),
				"an accepted transfer": inPhase("accepted", true),
				"a reconciled transfer without a token": inPhase("accepted", false),
				"a reconciled transfer": inPhase("reconciled", true),
				"a claimed project": inPhase("reconciled", false),
			},
		}).verifyProvider();
	} finally {
		await new Promise((resolve) => server.close(resolve));
	}
});
