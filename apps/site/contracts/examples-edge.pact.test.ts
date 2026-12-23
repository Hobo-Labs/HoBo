import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { MatchersV3, Pact, Verifier } from "@pact-foundation/pact";
import { afterEach, expect, it, vi } from "vitest";
import { post } from "../src/lib/examples/live/client.js";
import { handleLive } from "../src/lib/examples/live/edge/index.js";

const provider = "@hobo/site-examples-edge";
const headers = { "Content-Type": "application/json", "X-HoBo-Example": "1" };
const json = {
	"Content-Type": MatchersV3.regex(
		/^application\/json/u.source,
		"application/json",
	),
};
const refusal = "This action expired or belongs to a different session.";

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

async function serveEdge() {
	const noProvider = vi.fn<typeof fetch>(async () => {
		throw new Error("The contract reached a cloud provider.");
	});
	const server = createServer(async (incoming, outgoing) => {
		const origin = `http://${incoming.headers.host}`;
		const response = await handleLive(
			new Request(new URL(incoming.url ?? "/", origin), {
				method: incoming.method,
				headers: {
					Origin: origin,
					"Content-Type": incoming.headers["content-type"] ?? "",
					"X-HoBo-Example": String(incoming.headers["x-hobo-example"] ?? ""),
				},
				body: await buffer(incoming),
			}),
			crypto.randomUUID() + crypto.randomUUID(),
			noProvider,
		);
		outgoing.writeHead(response.status, Object.fromEntries(response.headers));
		outgoing.end(await response.text());
	});
	await new Promise<void>((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve()),
	);
	const address = server.address();
	if (!(address instanceof Object))
		throw new Error("The edge server has no port.");
	return { server, noProvider, url: `http://127.0.0.1:${address.port}` };
}

it("holds the examples page and its edge handler to one contract", async () => {
	vi.stubEnv("HTTPS_PROXY", "");
	vi.stubEnv("HTTP_PROXY", "");
	const dir = await mkdtemp(join(tmpdir(), "examples-edge-pact-"));
	const { server, noProvider, url } = await serveEdge();
	try {
		const pact = new Pact({
			consumer: "@hobo/site-examples-page",
			provider,
			dir,
			logLevel: "error",
		});
		await pact
			.addInteraction()
			.uponReceiving("a list without saved receipts")
			.withRequest("POST", "/api/live/list", (request) =>
				request.headers(headers).jsonBody({ body: {}, receipts: [] }),
			)
			.willRespondWith(200, (response) =>
				response.headers(json).jsonBody({ data: { copies: [] }, active: [] }),
			)
			.executeTest(async (mock) => {
				openPage(mock.url);
				expect(await post("list")).toEqual({ copies: [] });
			});
		await pact
			.addInteraction()
			.uponReceiving("a claim whose receipt is gone")
			.withRequest("POST", "/api/live/claim", (request) =>
				request
					.headers(headers)
					.jsonBody({ body: { id: "greeting" }, receipts: [""] }),
			)
			.willRespondWith(400, (response) =>
				response.headers(json).jsonBody({ error: refusal }),
			)
			.executeTest(async (mock) => {
				openPage(mock.url);
				await expect(post("claim", { id: "greeting" })).rejects.toThrow(
					refusal,
				);
			});
		vi.unstubAllGlobals();

		const files = (await readdir(dir, { recursive: true })).filter((file) =>
			file.endsWith(".json"),
		);
		expect(files).toHaveLength(1);
		await new Verifier({
			provider,
			providerBaseUrl: url,
			pactUrls: files.map((file) => join(dir, file)),
			logLevel: "error",
		}).verifyProvider();
		expect(noProvider).not.toHaveBeenCalled();
	} finally {
		server.closeAllConnections();
		server.close();
		await rm(dir, { recursive: true, force: true });
	}
});

function openPage(edge: string) {
	const network = globalThis.fetch;
	vi.stubGlobal("document", { querySelector: () => ({}) });
	vi.stubGlobal("fetch", (path: string, init: RequestInit) =>
		network(new URL(path, edge), {
			method: init.method ?? "GET",
			headers: init.headers ?? {},
			body: init.body ?? null,
		}),
	);
}
