import { createHash } from "node:crypto";
import { createServer, type Server } from "node:https";
import { afterAll, beforeAll, expect, it } from "vitest";
import { probeOwnedIngress } from "../src/operations/domain-evidence.js";
import { close, listen, type Pair, selfSigned } from "./support/tls.js";

const host = "app.example.org";
const page = "<h1>ready</h1>";
const digest = (body: string) =>
	createHash("sha256").update(body).digest("hex");
const large = "x".repeat(1_048_577);
let server: Server;
let pair: Pair;
let port = 0;
let respond: "page" | "redirect" | "large" | "cut" = "page";
const hosts: (string | undefined)[] = [];

beforeAll(async () => {
	pair = selfSigned(host, `subjectAltName=DNS:${host}`);
	server = createServer(pair, (request, response) => {
		hosts.push(request.headers.host);
		if (respond === "redirect")
			response.writeHead(302, { location: "/" }).end(page);
		else if (respond === "large") response.end(large);
		else if (respond === "cut") {
			response.writeHead(200, { "content-length": page.length + 1 });
			response.write(page, () => response.destroy());
		} else response.end(page);
	});
	port = await listen(server);
});

afterAll(() => close(server));

const endpoint = (body = page) => ({
	address: "127.0.0.1",
	port,
	expectedSha256: digest(body),
	ca: pair.cert,
});

it("accepts only the reviewed response from a certificate for the hostname", async () => {
	respond = "page";
	expect(await probeOwnedIngress("APP.example.org.", endpoint())).toBe(true);
	expect(hosts).toEqual([host]);
	expect(await probeOwnedIngress(host, endpoint("other"))).toBe(false);
	expect(await probeOwnedIngress("other.example.org", endpoint())).toBe(false);
	expect(await probeOwnedIngress(host, { ...endpoint(), ca: undefined })).toBe(
		false,
	);
	expect(await probeOwnedIngress(host, endpoint(), AbortSignal.abort())).toBe(
		false,
	);
	expect(hosts).toEqual([host, host]);
});

it.each([
	["redirect", page],
	["large", large],
	["cut", page],
] as const)("refuses a %s response", async (kind, body) => {
	respond = kind;
	expect(await probeOwnedIngress(host, endpoint(body))).toBe(false);
});

it.each([
	{ address: "ingress.example.org" },
	{ port: 0 },
	{ port: 65_536 },
	{ port: 1.5 },
	{ expectedSha256: "0".repeat(63) },
])("refuses the unverified endpoint %o", (change) => {
	expect(() => probeOwnedIngress(host, { ...endpoint(), ...change })).toThrow(
		/verified ingress/,
	);
});
