import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createRelayOwnerLogin,
	RelayOwnerSignOutError,
} from "@hobo/ci-gh-actions";
import { MatchersV3, Pact, Verifier } from "@pact-foundation/pact";
import { expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import signIn from "../../contracts/relay-owner-login.pact.json";
import {
	parseRelayOrigin,
	type RelayLoginDeps,
	signInToRelay,
} from "../../src/relay-owner-session.js";

const ORIGIN = "https://relay.example";
const PATH = "/owner-login/sign-out-everywhere";
const EPOCH = 1_800_000_000_001;
const SESSION = "S".repeat(52);
const WRITER = {
	clientId: "00000000-0000-0000-0000-000000000000",
	clientSecret: "synthetic-writer-secret-0000",
};

const SCENARIOS = [
	{ state: "the config service accepts the writer", status: 200 },
	{
		state: "the config service refuses the writer",
		status: 403,
		error: "writer_refused",
		code: "HOBO_RELAY_SIGN_OUT_WRITER_REFUSED",
	},
	{
		state: "the config service holds an entry HoBo did not make",
		status: 409,
		error: "ownership_unproven",
		code: "HOBO_RELAY_SIGN_OUT_OWNERSHIP_UNPROVEN",
	},
	{
		state: "the config service is unavailable",
		status: 502,
		error: "store_unavailable",
		code: "HOBO_RELAY_SIGN_OUT_STORE_UNAVAILABLE",
	},
	{
		state: "the relay has no Infisical config service",
		status: 409,
		error: "not_configured",
		code: "HOBO_RELAY_SIGN_OUT_NOT_CONFIGURED",
	},
] as const;
type State = (typeof SCENARIOS)[number]["state"];

function relayAt(url: string): RelayLoginDeps {
	return {
		now: () => EPOCH,
		sleep: async () => undefined,
		fetch: async (input, init) => {
			const { origin, pathname } = new URL(String(input));
			expect(origin).toBe(ORIGIN);
			if (pathname === PATH) return fetch(`${url}${pathname}`, init);
			const recorded = signIn.interactions.find(
				({ request, response }) =>
					request.path === pathname && response.status === 200,
			);
			return Response.json(recorded?.response.body);
		},
	};
}

function openProvider(state: State) {
	const sealingKey = randomBytes(32);
	const outcomes = {
		"the config service accepts the writer": async () => EPOCH,
		"the config service refuses the writer": async () => {
			throw new RelayOwnerSignOutError("writer_refused");
		},
		"the config service holds an entry HoBo did not make": async () => {
			throw new RelayOwnerSignOutError("ownership_unproven");
		},
		"the config service is unavailable": async () => {
			throw new RelayOwnerSignOutError("store_unavailable");
		},
		"the relay has no Infisical config service": undefined,
	};
	const signOutEverywhere = outcomes[state];
	return createRelayOwnerLogin({
		publicOrigin: ORIGIN,
		clientId: "Iv1.relay",
		clientSecret: "client-secret",
		sealingKey,
		github: {
			request: async () => new Response(null, { status: 404 }),
			appRequest: async () =>
				Response.json({ account: { id: 42, login: "owner", type: "User" } }),
		},
		installationToken: async () => "unused",
		account: async () => ({
			accountId: "hobo-labs",
			installationIds: [10],
			scopes: ["policy:read"],
			sessionsIssuedBeforeMs: 0,
		}),
		families: {
			spend: async () => "first",
			revoke: async () => undefined,
			revoked: async () => false,
		},
		...(signOutEverywhere
			? {
					signOutEverywhere: async (_account, writer) => {
						expect(writer).toEqual(WRITER);
						return signOutEverywhere();
					},
				}
			: undefined),
		fetch: async (input) => {
			const { pathname } = new URL(String(input));
			if (pathname === "/login/device/code")
				return Response.json({
					device_code: "github-device-code",
					user_code: "ABCD-EFGH",
					verification_uri: "https://github.com/login/device",
					expires_in: 900,
					interval: 5,
				});
			if (pathname === "/login/oauth/access_token")
				return Response.json({
					access_token: "ghu_owner",
					token_type: "bearer",
				});
			if (pathname === "/user")
				return Response.json({ id: 42, login: "owner" });
			return new Response(null, { status: 204 });
		},
	});
}

async function ownerBearer(login: ReturnType<typeof openProvider>) {
	const ask = async (path: string, body: Readonly<Record<string, string>>) =>
		(
			await login.handle(
				new Request(`${ORIGIN}${path}`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(body),
				}),
			)
		)?.json();
	const device = z
		.object({ device_code: z.string() })
		.parse(await ask("/owner-login/device", {}));
	const session = z
		.object({ session_token: z.string() })
		.parse(await ask("/owner-login/token", device));
	return `Bearer ${session.session_token}`;
}

async function verifyProvider(pactUrls: string[]) {
	let login = openProvider(SCENARIOS[0].state);
	let authorization = await ownerBearer(login);
	const server = createServer(async (request, response) => {
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(Buffer.from(chunk));
		const answer = await login.handle(
			new Request(`${ORIGIN}${request.url}`, {
				method: request.method ?? "POST",
				headers: { "content-type": "application/json", authorization },
				body: Buffer.concat(chunks),
			}),
		);
		response.writeHead(
			answer?.status ?? 404,
			Object.fromEntries(answer?.headers ?? []),
		);
		response.end(await answer?.text());
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const { port } = z.object({ port: z.number() }).parse(server.address());
	try {
		await new Verifier({
			provider: "HoboCiRelayOwnerLogin",
			providerBaseUrl: `http://127.0.0.1:${port}`,
			pactUrls,
			logLevel: "error",
			stateHandlers: Object.fromEntries(
				SCENARIOS.map(({ state }) => [
					state,
					async () => {
						login = openProvider(state);
						authorization = await ownerBearer(login);
					},
				]),
			),
		}).verifyProvider();
	} finally {
		server.close();
	}
}

it("signs out everywhere, and names each refusal, as the shipped relay answers", async () => {
	vi.stubEnv("HTTPS_PROXY", "");
	vi.stubEnv("HTTP_PROXY", "");
	const dir = await mkdtemp(join(tmpdir(), "relay-sign-out-pact-"));
	onTestFinished(async () => {
		vi.unstubAllEnvs();
		await rm(dir, { recursive: true, force: true });
	});
	const pact = new Pact({
		consumer: "HoboCli",
		provider: "HoboCiRelayOwnerLogin",
		dir,
		logLevel: "error",
	});
	for (const scenario of SCENARIOS)
		await pact
			.addInteraction()
			.given(scenario.state)
			.uponReceiving(`sign out everywhere: ${scenario.state}`)
			.withRequest("POST", PATH, (request) => {
				request.headers({
					Authorization: `Bearer ${SESSION}`,
					"Content-Type": "application/json",
				});
				request.jsonBody({
					writer_client_id: WRITER.clientId,
					writer_client_secret: WRITER.clientSecret,
				});
			})
			.willRespondWith(scenario.status, (response) => {
				response.headers({ "Cache-Control": "no-store" });
				response.jsonBody(
					"error" in scenario
						? { error: scenario.error }
						: { sessions_issued_before_ms: MatchersV3.integer(EPOCH) },
				);
			})
			.executeTest(async ({ url }) => {
				const session = await signInToRelay({
					origin: parseRelayOrigin(ORIGIN),
					deps: relayAt(url),
					present: async () => undefined,
				});
				const answer = session.signOutEverywhere(WRITER);
				if ("code" in scenario)
					await expect(answer).rejects.toMatchObject({ code: scenario.code });
				else await expect(answer).resolves.toBe(EPOCH);
			});
	const files = (await readdir(dir)).map((file) => join(dir, file));
	expect(files).toHaveLength(1);
	await verifyProvider(files);
}, 60_000);
