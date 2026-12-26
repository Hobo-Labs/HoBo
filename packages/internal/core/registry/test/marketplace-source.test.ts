import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it, onTestFinished } from "vitest";
import pact from "../contracts/pacts/registry-boundary.pact.json" with {
	type: "json",
};
import {
	httpListingSource,
	LISTINGS_PATH,
	openMarketplace,
	parseMarketplaceTrust,
} from "../src/marketplace/index.js";
import { signer } from "./support/signed-registry.js";

async function serve(listener: RequestListener): Promise<string> {
	const server = createServer(listener);
	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", resolve);
	});
	onTestFinished(() => {
		server.close();
	});
	const { port } = server.address() as AddressInfo;
	return `http://127.0.0.1:${port}`;
}

const recorded = pact.interactions.find(
	({ request }) => request.path === LISTINGS_PATH,
);

it("reads the recorded list of entries over HTTP", async () => {
	if (recorded === undefined) throw new Error("the contract serves no list");
	const { request, response } = recorded;
	const registry = await serve(
		({ method, url, headers: { accept } }, reply) => {
			const asked =
				method === request.method &&
				url === request.path &&
				accept === request.headers.accept;
			reply
				.writeHead(asked ? response.status : 404, response.headers)
				.end(JSON.stringify(response.body));
		},
	);
	const marketplace = openMarketplace({
		listings: httpListingSource(registry),
		trust: parseMarketplaceTrust({
			publishers: [
				{
					id: "acme",
					name: "Acme Tools",
					tier: "verified",
					signing: signer("acme").signing,
					builders: [],
				},
			],
			reviewers: [],
		}),
		viewer: { tenant: "t1", organizations: [] },
		now: () => 1_754_000_000_000,
	});
	expect(await marketplace.search({})).toMatchObject([
		{ name: "kv-cache", version: "1.0.0", state: "refused" },
	]);
});

it.each([
	{ status: 500, headers: {}, body: "{}", error: "HTTP 500" },
	{
		status: 302,
		headers: { location: "http://127.0.0.1:1/" },
		body: "",
		error: "HTTP 302",
	},
	{ status: 200, headers: {}, body: "<html>", error: "JSON" },
])("refuses an answer of $error", async ({ status, headers, body, error }) => {
	const registry = await serve((_request, reply) => {
		reply.writeHead(status, headers).end(body);
	});
	await expect(httpListingSource(registry)()).rejects.toThrow(error);
});

it.each([
	"http://registry.example",
	"http://registry.example:8080",
	"ftp://127.0.0.1:21",
	"https://user:pass@registry.example",
])("does not read from %s", (registry) => {
	expect(() => httpListingSource(registry)).toThrow("registry");
});
