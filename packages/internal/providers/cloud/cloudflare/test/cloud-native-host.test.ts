import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { mustGet } from "@hobo/core/total-access";
import { parsePactDocument } from "@hobo/testing-contract-harness";
import { type PactWorld, pactBackedTransport } from "@hobo/testing-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	CLOUDFLARE_REMOTE_HANDLER_UNBOUND,
	CLOUDFLARE_TOKEN_VERIFY_URL,
	CloudflareCloudNativeError,
	createCloudflareCloudNativeProvider,
} from "../src/cloud-native-host.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()?.();
});

const ensureCtx = { hoboHome: "/tmp" };
const serveCtx = (
	overrides: Partial<{
		bindleEnv: Record<string, string>;
		privateComponents: { resourceName: string; projectDir: string }[];
	}> = {},
) => ({
	hoboHome: "/tmp",
	projectDir: "/tmp",
	privateComponents: [{ resourceName: "api", projectDir: "/tmp" }],
	...overrides,
});

const CLOUD_NATIVE_HOST_PACT_PATH = fileURLToPath(
	new URL(
		"../contracts/provider-cloudflare-cloud-native-host.pact.json",
		import.meta.url,
	),
);
const CLOUD_NATIVE_HOST_PACT = parsePactDocument(
	JSON.parse(readFileSync(CLOUD_NATIVE_HOST_PACT_PATH, "utf8")),
	CLOUD_NATIVE_HOST_PACT_PATH,
);

const worlds: PactWorld[] = [];
afterEach(() => {
	for (const finished of worlds.splice(0)) {
		expect(finished.countUnmatched()).toBe(0);
		expect(finished.fidelityViolations()).toEqual([]);
	}
});

function pactWorld(): PactWorld {
	const world = pactBackedTransport(CLOUD_NATIVE_HOST_PACT);
	worlds.push(world);
	return world;
}

describe("cloudflare cloud-native provider: credential gate", () => {
	it("fails closed without credentials, naming both missing vars", async () => {
		const provider = createCloudflareCloudNativeProvider({});
		const result = await provider.ensure(ensureCtx);
		expect(result.ready).toBe(false);
		expect(result.details).toEqual({
			provider: "cloudflare",
			implemented: true,
			credentialGated: true,
			missing: ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"],
		});
	});

	it("names only the absent credential", async () => {
		const provider = createCloudflareCloudNativeProvider({
			apiToken: "token-value",
		});
		const result = await provider.ensure(ensureCtx);
		expect(result.ready).toBe(false);
		expect(result.details?.missing).toEqual(["CLOUDFLARE_ACCOUNT_ID"]);
	});

	it("never leaks credential values in the gated result", async () => {
		const provider = createCloudflareCloudNativeProvider({
			apiToken: "super-secret-token",
		});
		const result = await provider.ensure(ensureCtx);
		expect(JSON.stringify(result)).not.toContain("super-secret-token");
	});

	it("servePrivate without a bound endpoint answers 501 with remediation", async () => {
		const provider = createCloudflareCloudNativeProvider({});
		const serve = await provider.servePrivate(serveCtx());
		cleanups.push(() => serve.close());
		expect(serve.isolation).toEqual({
			isolateBoundary: "cloudflare-worker",
			privateSandboxes: 0,
			details: { mode: "remote-proxy" },
		});
		const response = await mustGet(
			serve.handlers,
			"api",
		)(new Request("http://internal/hello"));
		expect(response.status).toBe(501);
		const body = await response.json();
		expect(body.error).toBe(CLOUDFLARE_REMOTE_HANDLER_UNBOUND);
		expect(body.resource).toBe("api");
		expect(body.remediation).toContain("HOBO_CLOUD_NATIVE_ENDPOINT_API");
	});

	it("close() clears the handler map", async () => {
		const provider = createCloudflareCloudNativeProvider({});
		const serve = await provider.servePrivate(serveCtx());
		expect(serve.handlers.size).toBe(1);
		await serve.close();
		expect(serve.handlers.size).toBe(0);
	});
});

describe("cloudflare cloud-native provider: token verify against the hand-authored pact", () => {
	const provider = (apiToken: string, world: PactWorld) =>
		createCloudflareCloudNativeProvider({
			accountId: "acct-1",
			apiToken,
			fetchImpl: world.fetchImpl,
		});

	it("sends the recorded verify request and reports ready", async () => {
		const world = pactWorld();
		const result = await provider("tok-active-0001", world).ensure(ensureCtx);
		expect(world.calls.map((call) => `${call.method} ${call.path}`)).toEqual([
			`GET ${new URL(CLOUDFLARE_TOKEN_VERIFY_URL).pathname}`,
		]);
		expect(result.ready).toBe(true);
		expect(result.details).toEqual({
			provider: "cloudflare",
			implemented: true,
			tokenStatus: "active",
		});
	});

	it.each([
		["tok-disabled-0001", "disabled"],
		["tok-expired-0001", "expired"],
	])(
		"throws a typed error for a token answered as %s",
		async (token, status) => {
			const failure = await provider(token, pactWorld())
				.ensure(ensureCtx)
				.catch((error) => error);
			expect(failure).toBeInstanceOf(CloudflareCloudNativeError);
			expect(failure.message).toContain(`not active (status: ${status})`);
		},
	);

	it("throws a typed error with remediation when Cloudflare refuses the token", async () => {
		const failure = await provider("tok-invalid-0001", pactWorld())
			.ensure(ensureCtx)
			.catch((error) => error);
		expect(failure).toBeInstanceOf(CloudflareCloudNativeError);
		expect(failure.message).toMatch(/HTTP 401/);
		expect(failure.remediation).toMatch(/API Token/i);
	});

	it("reports a token the pact does not record as a fidelity violation", async () => {
		const world = pactBackedTransport(CLOUD_NATIVE_HOST_PACT);
		await provider("tok-unrecorded", world)
			.ensure(ensureCtx)
			.catch(() => undefined);
		expect(
			world.fidelityViolations().map((violation) => violation.kind),
		).toEqual(["header-mismatch"]);
	});
});

describe("cloudflare cloud-native provider: token verify payload outside the contract", () => {
	it("throws a typed error on a payload without Cloudflare's envelope", async () => {
		const provider = createCloudflareCloudNativeProvider({
			accountId: "acct-1",
			apiToken: "tok-1",
			fetchImpl: async () => Response.json({ nope: 1 }),
		});
		await expect(provider.ensure(ensureCtx)).rejects.toThrow(
			CloudflareCloudNativeError,
		);
	});
});

describe("cloudflare cloud-native provider: remote proxy", () => {
	it("forwards to the bound endpoint and relays status + body", async () => {
		const seen: { method: string; url: string; body: string }[] = [];
		const server = createServer((req, res) => {
			const chunks: Buffer[] = [];
			req.on("data", (chunk) => chunks.push(chunk));
			req.on("end", () => {
				seen.push({
					method: req.method ?? "",
					url: req.url ?? "",
					body: Buffer.concat(chunks).toString("utf8"),
				});
				res.statusCode = 418;
				res.setHeader("content-type", "text/plain");
				res.end(`teapot:${req.url}`);
			});
		});
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);
		cleanups.push(
			() => new Promise((resolve) => server.close(() => resolve())),
		);
		// SAFETY: assertion required at this I/O or test boundary.
		const { port } = server.address() as AddressInfo;

		const provider = createCloudflareCloudNativeProvider({});
		const serve = await provider.servePrivate(
			serveCtx({
				bindleEnv: {
					HOBO_CLOUD_NATIVE_ENDPOINT_API: `http://127.0.0.1:${port}`,
				},
			}),
		);
		cleanups.push(() => serve.close());
		const response = await mustGet(
			serve.handlers,
			"api",
		)(
			new Request("http://internal/things/1?q=yes", {
				method: "POST",
				body: "ping",
			}),
		);
		expect(response.status).toBe(418);
		expect(await response.text()).toBe("teapot:/things/1?q=yes");
		expect(seen).toEqual([
			{ method: "POST", url: "/things/1?q=yes", body: "ping" },
		]);
	});

	it("keeps network-path requests on the bound origin", async () => {
		const seen: Array<{ url: string; authorization: string | null }> = [];
		const fetchImpl: typeof fetch = async (input, init) => {
			seen.push({
				url: String(input),
				authorization: new Headers(init?.headers).get("authorization"),
			});
			return new Response("ok");
		};
		const provider = createCloudflareCloudNativeProvider({ fetchImpl });
		const serve = await provider.servePrivate(
			serveCtx({
				bindleEnv: {
					HOBO_CLOUD_NATIVE_ENDPOINT_API: "https://trusted.example/base",
				},
			}),
		);
		cleanups.push(() => serve.close());
		await mustGet(
			serve.handlers,
			"api",
		)(
			new Request("https://internal//attacker.example/collect?q=1", {
				headers: { authorization: "Bearer sentinel" },
			}),
		);
		expect(seen).toEqual([
			{
				url: "https://trusted.example//attacker.example/collect?q=1",
				authorization: "Bearer sentinel",
			},
		]);
	});

	it("blocks redirects outside the bound origin without forwarding private headers", async () => {
		let leaked = false;
		const receiver = createServer((req, res) => {
			leaked = req.headers["x-api-key"] === "sentinel";
			res.end("received");
		});
		await new Promise<void>((resolve) =>
			receiver.listen(0, "127.0.0.1", resolve),
		);
		cleanups.push(
			() => new Promise((resolve) => receiver.close(() => resolve())),
		);
		const destination = receiver.address();
		if (!(destination instanceof Object))
			throw new Error("receiver address missing");
		const redirector = createServer((_req, res) => {
			res.writeHead(302, {
				location: `http://127.0.0.1:${destination.port}/collect`,
			});
			res.end();
		});
		await new Promise<void>((resolve) =>
			redirector.listen(0, "127.0.0.1", resolve),
		);
		cleanups.push(
			() => new Promise((resolve) => redirector.close(() => resolve())),
		);
		const source = redirector.address();
		if (!(source instanceof Object))
			throw new Error("redirector address missing");
		const provider = createCloudflareCloudNativeProvider();
		const serve = await provider.servePrivate(
			serveCtx({
				bindleEnv: {
					HOBO_CLOUD_NATIVE_ENDPOINT_API: `http://127.0.0.1:${source.port}`,
				},
			}),
		);
		cleanups.push(() => serve.close());
		const response = await mustGet(
			serve.handlers,
			"api",
		)(
			new Request("http://internal/path", {
				headers: { "x-api-key": "sentinel" },
			}),
		);
		expect(response.status).toBe(502);
		expect(response.headers.get("location")).toBeNull();
		expect(leaked).toBe(false);
	});

	it("preserves redirects within the bound origin and conditional responses", async () => {
		const responses = [
			new Response(null, { status: 302, headers: { location: "/next" } }),
			new Response(null, { status: 304, headers: { etag: '"fresh"' } }),
		];
		const provider = createCloudflareCloudNativeProvider({
			fetchImpl: async () => {
				const response = responses.shift();
				if (!response) throw new Error("unexpected fetch");
				return response;
			},
		});
		const serve = await provider.servePrivate(
			serveCtx({
				bindleEnv: {
					HOBO_CLOUD_NATIVE_ENDPOINT_API: "https://trusted.example",
				},
			}),
		);
		cleanups.push(() => serve.close());
		const handler = mustGet(serve.handlers, "api");
		const redirect = await handler(new Request("https://internal/path"));
		expect(redirect.status).toBe(302);
		expect(redirect.headers.get("location")).toBe("/next");
		const conditional = await handler(new Request("https://internal/path"));
		expect(conditional.status).toBe(304);
		expect(conditional.headers.get("etag")).toBe('"fresh"');
	});

	it("rejects a malformed bound endpoint with a typed error", async () => {
		const provider = createCloudflareCloudNativeProvider({});
		await expect(
			provider.servePrivate(
				serveCtx({
					bindleEnv: { HOBO_CLOUD_NATIVE_ENDPOINT_API: "not a url" },
				}),
			),
		).rejects.toThrow(CloudflareCloudNativeError);
	});
});

describe("provider configuration", () => {
	it("reads no Cloudflare API token from the process environment", async () => {
		vi.stubEnv("CLOUDFLARE_API_TOKEN", "ambient-token");
		try {
			const cloudflare = createCloudflareCloudNativeProvider({
				accountId: "account",
			});
			const result = await cloudflare.ensure(ensureCtx);
			expect(result.ready).toBe(false);
			expect(result.details?.missing).toEqual(["CLOUDFLARE_API_TOKEN"]);
		} finally {
			vi.unstubAllEnvs();
		}
	});
});
