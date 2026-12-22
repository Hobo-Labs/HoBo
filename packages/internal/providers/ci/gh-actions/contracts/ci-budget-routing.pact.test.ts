import { once } from "node:events";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHostedCiBudgetRoutingBridge } from "@hobo/ci-core";
import { foldBudgetSignals } from "@hobo/economics-broker";
import { MatchersV3, Pact, Verifier } from "@pact-foundation/pact";
import { expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { createCiRelayClient } from "../src/client.js";
import { createNodeRelayHandler } from "../src/node-http.js";
import { commonBudget } from "../test/fixtures/common-budget.js";
import { desired } from "../test/fixtures/desired-policy.js";
import { hostedControl } from "../test/support/hosted-control-world.js";

const origin = "https://relay.example";
const path = "/ci/accounts/self/budget-signals";
const authorization =
	"Bearer station-ci-budget-token-with-at-least-32-characters";
const budgetPolicy = {
	...commonBudget("manual-1", 100_000_000),
	tenantId: "account-a",
	budgetId: "ci",
	revision: "r1",
};
const state = "account-a declares a ci budget policy at revision 2";

function crossing() {
	const [, signal] = foldBudgetSignals(
		[
			{
				type: "meter.UsageRecorded",
				data: {
					tenantId: "account-a",
					budgetId: "ci",
					periodId: "manual-1",
					costUsd: 80,
				},
			},
		],
		{
			budgetUsd: 100,
			thresholds: [0.8],
			identity: {
				tenantId: "account-a",
				budgetId: "ci",
				periodId: "manual-1",
				policyRevision: "r1",
			},
		},
	).signals;
	if (!signal) throw new Error("missing threshold crossing");
	return signal;
}

function accountState(revision: number) {
	return {
		revision,
		account: { id: "account-a", budgetPolicy },
		updatedAt: MatchersV3.string("2026-10-27T12:00:00Z"),
	};
}

async function arrange() {
	const world = hostedControl();
	const written = await world.request(
		"/ci/accounts/self/policy",
		"PUT",
		"admin",
		{ ...desired(), budgetPolicy, thresholds: [{ fraction: 1, allow: [] }] },
	);
	expect(written.status).toBe(200);
	return world;
}

async function verify(pactUrls: string[]) {
	vi.stubEnv("HTTPS_PROXY", "");
	vi.stubEnv("HTTP_PROXY", "");
	onTestFinished(() => {
		vi.unstubAllEnvs();
	});
	let world = await arrange();
	const adapt = createNodeRelayHandler({
		origin,
		handle: async (request) =>
			(await world.handler(request)) ?? new Response(null, { status: 404 }),
	});
	const server = createServer((request, response) => {
		void adapt(request, response);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const { port } = z.object({ port: z.number() }).parse(server.address());
	try {
		await new Verifier({
			provider: "HoboCiAccountControlApi",
			providerBaseUrl: `http://127.0.0.1:${port}`,
			pactUrls,
			logLevel: "error",
			requestFilter: (request, _response, next) => {
				request.headers.authorization = "Bearer observer";
				next();
			},
			stateHandlers: {
				[state]: async () => {
					world = await arrange();
				},
			},
		}).verifyProvider();
	} finally {
		server.close();
	}
}

it("routes a Broker crossing through the shipped client to the hosted control API", async () => {
	const signal = crossing();
	const dir = await mkdtemp(join(tmpdir(), "ci-budget-routing-pact-"));
	try {
		const pact = new Pact({
			consumer: "HoboCiBudgetRouting",
			provider: "HoboCiAccountControlApi",
			dir,
			logLevel: "error",
		});
		pact
			.addInteraction()
			.given(state)
			.uponReceiving("read current account signal state")
			.withRequest("GET", path, (request) => {
				request.headers({ Authorization: authorization });
			})
			.willRespondWith(200, (response) => {
				response.jsonBody(accountState(2));
			});
		await pact
			.addInteraction()
			.given(state)
			.uponReceiving("publish a scoped crossing at the observed revision")
			.withRequest("POST", path, (request) => {
				request.headers({
					Authorization: authorization,
					"Content-Type": "application/json",
					"If-Match": '"2"',
				});
				request.jsonBody(signal);
			})
			.willRespondWith(200, (response) => {
				response.jsonBody(accountState(3));
			})
			.executeTest(async (mock) => {
				const bridge = createHostedCiBudgetRoutingBridge({
					accountId: "account-a",
					tenantId: "account-a",
					client: createCiRelayClient({
						origin,
						accountToken: () => authorization.slice("Bearer ".length),
						fetch: async (url, init) => {
							const served = await fetch(
								String(url).replace(origin, mock.url),
								init,
							);
							return new Response(await served.arrayBuffer(), served);
						},
					}),
				});
				expect(await bridge.accept(JSON.stringify(signal))).toEqual({
					changed: true,
					revision: 3,
				});
			});
		const files = (await readdir(dir)).map((file) => join(dir, file));
		expect(files).toHaveLength(1);
		await verify(files);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
