import { once } from "node:events";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer, connect as tcpConnect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MessageProviderPact, Pact } from "@pact-foundation/pact";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createEgressProxyFactoryWith } from "../../src/egress/proxy.js";

const provider = "FleetAgentEgressProxy";
const PUBLIC = "93.184.216.34";
const METADATA = "169.254.169.254";
const answered = (opened: string) => ({ status: 200, opened: [opened] });
const refused = { status: 403, opened: [] };
const malformed = { status: 400, opened: [] };

const jobs = [
	{
		asks: "a tunnel to a host its order lists",
		lists: "allowed.test",
		request: "CONNECT allowed.test:443",
		gets: answered(`${PUBLIC}:443`),
	},
	{
		asks: "a page of a host its order lists",
		lists: "allowed.test",
		request: "GET http://allowed.test/hello",
		gets: answered(`${PUBLIC}:80`),
	},
	{
		asks: "a tunnel to a host its order does not list",
		lists: "allowed.test",
		request: "CONNECT other.test:443",
		gets: refused,
	},
	{
		asks: "a page of a host its order does not list",
		lists: "allowed.test",
		request: "GET http://other.test/",
		gets: refused,
	},
	{
		asks: "a tunnel to a subdomain of a listed host",
		lists: "allowed.test",
		request: "CONNECT sub.allowed.test:443",
		gets: refused,
	},
	{
		asks: "a tunnel to the cloud metadata address, which its order lists",
		lists: METADATA,
		request: `CONNECT ${METADATA}:80`,
		gets: refused,
	},
	{
		asks: "a page of the cloud metadata address, which its order lists",
		lists: METADATA,
		request: `GET http://${METADATA}/latest/meta-data/`,
		gets: refused,
	},
	{
		asks: "a tunnel to a link-local address, which its order lists",
		lists: "169.254.170.2",
		request: "CONNECT 169.254.170.2:80",
		gets: refused,
	},
	{
		asks: "a page of a link-local address, which its order lists",
		lists: "169.254.170.2",
		request: "GET http://169.254.170.2/v2/credentials",
		gets: refused,
	},
	{
		asks: "a tunnel to a listed host that also resolves to the metadata address",
		lists: "rebind.test",
		request: "CONNECT rebind.test:443",
		gets: refused,
	},
	{
		asks: "a tunnel to a listed host that resolves to the agent's machine",
		lists: "local.test",
		request: "CONNECT local.test:443",
		gets: refused,
	},
	{
		asks: "a tunnel without a port",
		lists: "allowed.test",
		request: "CONNECT allowed.test",
		gets: malformed,
	},
	{
		asks: "a page of the proxy itself",
		lists: "allowed.test",
		request: "GET /hello",
		gets: malformed,
	},
];

const addresses = new Map([
	["allowed.test", [PUBLIC]],
	["other.test", [PUBLIC]],
	["sub.allowed.test", [PUBLIC]],
	["rebind.test", [PUBLIC, METADATA]],
	["local.test", ["127.0.0.1"]],
]);

const upstream = createServer((socket) => {
	socket.once("data", () =>
		socket.end("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n"),
	);
});

async function portOf(server: typeof upstream): Promise<number> {
	const address = server.address();
	if (address === null || !(address instanceof Object))
		throw new Error("no port");
	return address.port;
}

async function statusFrom(port: number, request: string): Promise<number> {
	const socket = tcpConnect(port, "127.0.0.1");
	await once(socket, "connect");
	socket.write(`${request} HTTP/1.1\r\nHost: job.test\r\n\r\n`);
	const [answer] = await once(socket, "data");
	socket.destroy();
	const status = /^HTTP\/1\.1 (\d{3}) /u.exec(String(answer));
	if (!status) throw new Error("Expected an HTTP/1.1 status line");
	return Number(status[1]);
}

async function proxied({ lists, request }: (typeof jobs)[number]) {
	const opened: string[] = [];
	const upstreamPort = await portOf(upstream);
	const proxy = await createEgressProxyFactoryWith({
		fleetAllow: () => [],
		log: () => {},
		deps: {
			lookup: async (host) => addresses.get(host) ?? [],
			connect(address, port) {
				opened.push(`${address}:${port}`);
				return tcpConnect(upstreamPort, "127.0.0.1");
			},
		},
	}).open([lists]);
	try {
		const status = await statusFrom(Number(new URL(proxy.url).port), request);
		return { status, opened };
	} finally {
		await proxy.close();
	}
}

const received = new Map<string, unknown>();
let dir = "";
beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), "egress-proxy-pact-"));
	for (const { asks, gets } of jobs) {
		await new Pact({
			consumer: "SandboxedJob",
			provider,
			dir,
			logLevel: "error",
		})
			.addAsynchronousInteraction()
			.expectsToReceive(asks, (builder) => builder.withJSONContent(gets))
			.executeTest(async ({ contents }) => {
				received.set(asks, contents.content);
			});
	}
	upstream.listen(0, "127.0.0.1");
	await once(upstream, "listening");
});
afterAll(async () => {
	upstream.close();
	await rm(dir, { recursive: true, force: true });
});

it.each(jobs)("a sandboxed job asks for $asks", ({ asks, gets }) => {
	expect(received.get(asks)).toEqual(gets);
});

it("the egress proxy gives each of those answers", async () => {
	const files = await readdir(dir);
	expect(files).toHaveLength(1);
	const verified: string[] = [];
	await new MessageProviderPact({
		provider,
		logLevel: "error",
		pactUrls: files.map((file) => join(dir, file)),
		messageProviders: Object.fromEntries(
			jobs.map((job) => [
				job.asks,
				() => {
					verified.push(job.asks);
					return proxied(job);
				},
			]),
		),
	}).verify();
	expect(verified.sort()).toEqual(jobs.map((job) => job.asks).sort());
});
