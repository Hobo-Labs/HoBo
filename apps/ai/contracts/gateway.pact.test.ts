import { once } from "node:events";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pact, Verifier } from "@pact-foundation/pact";
import { expect, it, vi } from "vitest";
import { settings } from "../config/index.js";
import { gatewayServer } from "../platform/server.js";

it("verifies the authenticated team credit contract against the HTTP server", async () => {
	const dir = await mkdtemp(join(tmpdir(), "ai-pact-"));
	const config = await settings(
		{
			HOBO_AI_DATABASE: ":memory:",
			HOBO_AI_MODELS: "openai/gpt-4.1",
			HOBO_AI_ACCOUNTS: '[{"name":"default","credits":5}]',
		},
		{
			async resolve(ref) {
				return { token: ref.slice(8) };
			},
		},
	);
	const server = gatewayServer(config);
	const provider = "hobo-ai";
	try {
		vi.stubEnv("HTTPS_PROXY", "");
		vi.stubEnv("HTTP_PROXY", "");
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const address = server.address();
		if (!(address instanceof Object)) throw Error("Missing test port.");
		const pact = new Pact({
			consumer: "hobo-ai-reporting",
			provider,
			dir,
			logLevel: "error",
		});
		const headers = { Authorization: "Bearer HOBO_AI_TOKEN" };
		const statement = {
			balance: "5.000000",
			total_used: "0.000000",
			reserved: "0.000000",
		};
		await pact
			.addInteraction()
			.uponReceiving("a team balance request")
			.withRequest("GET", "/v1/credits", (req) => req.headers(headers))
			.willRespondWith(200, (res) => res.jsonBody(statement))
			.executeTest(async (mock) => {
				const result = await fetch(mock.url + "/v1/credits", { headers });
				expect(await result.json()).toMatchObject(statement);
			});
		await pact
			.addInteraction()
			.uponReceiving("an unauthenticated balance request")
			.withRequest("GET", "/v1/credits")
			.willRespondWith(401, (res) =>
				res.jsonBody({ error: { message: "Unauthorized" } }),
			)
			.executeTest(async (mock) => {
				expect((await fetch(mock.url + "/v1/credits")).status).toBe(401);
			});
		const files = await readdir(dir);
		expect(files).toHaveLength(1);
		await new Verifier({
			provider,
			requestFilter: (
				req: IncomingMessage,
				_res: ServerResponse,
				next: () => void,
			) => {
				req.headers.host = `127.0.0.1:${address.port}`;
				next();
			},
			providerBaseUrl: `http://127.0.0.1:${address.port}`,
			pactUrls: files.map((f) => join(dir, f)),
			logLevel: "error",
		}).verifyProvider();
	} finally {
		vi.unstubAllEnvs();
		server.closeAllConnections();
		server.close();
		await rm(dir, { recursive: true, force: true });
	}
}, 30000);
