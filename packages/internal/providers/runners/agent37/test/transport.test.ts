import { generateAgent37TestApiKey } from "@hobo/runners-agent37/fake";
import { pactBackedTransport } from "@hobo/testing-core";
import { describe, expect, it } from "vitest";
import {
	AGENT37_MAX_REQUEST_BYTES,
	createAgent37Transport,
} from "../src/index.js";
import {
	AGENT37_PACT_API_KEY,
	AGENT37_PACT_INSTANCE_ID,
	AGENT37_PACT_REVOKED_API_KEY,
	AGENT37_SANDBOX_API_PACT,
	replaceFirstAnswers,
	trackAgent37PactWorlds,
} from "./support/pact-agent37.js";

const pactWorld = trackAgent37PactWorlds();

const listRequest = {
	method: "GET" as const,
	url: "https://api.agent37.com/v1/instances",
	headers: { authorization: `Bearer ${AGENT37_PACT_API_KEY}` },
	timeoutMs: 20_000,
	maxResponseBytes: 4096,
};

const execRequest = {
	method: "POST" as const,
	url: `https://sandbox.agent37.app/v1/instances/${AGENT37_PACT_INSTANCE_ID}/exec`,
	headers: {
		"x-agent37-key": AGENT37_PACT_API_KEY,
		"content-type": "application/json",
	},
	body: JSON.stringify({ command: "node --version" }),
	timeoutMs: 20_000,
	maxResponseBytes: 4096,
};

function providerError(status: number, code: string, retryAfter?: string) {
	const headers = new Headers({ "content-type": "application/json" });
	if (retryAfter !== undefined) headers.set("retry-after", retryAfter);
	return () =>
		new Response(
			JSON.stringify({ error: { code, message: "injected fault" } }),
			{ status, headers },
		);
}

describe("Agent37 transport authority and bounds", () => {
	it("allows only documented HTTPS origins and /v1 paths", async () => {
		const world = pactWorld();
		const hosts: string[] = [];
		const transport = createAgent37Transport({
			fetchImpl: (input, init) => {
				hosts.push(new URL(String(input)).host);
				return world.fetchImpl(input, init);
			},
		});
		expect((await transport(listRequest)).status).toBe(200);
		expect((await transport(execRequest)).status).toBe(200);
		expect(hosts).toEqual(["api.agent37.com", "sandbox.agent37.app"]);
		for (const url of [
			"http://api.agent37.com/v1/instances",
			"https://evil.example/v1/instances",
			"https://api.agent37.com.evil.example/v1/instances",
			"https://api.agent37.com:444/v1/instances",
			"https://api.agent37.com/v2/instances",
			"https://api.agent37.com/v1/instances/%2f%2e%2e%2fusage",
		]) {
			await expect(transport({ ...listRequest, url })).rejects.toMatchObject({
				name: "TransportGuardError",
			});
		}
		expect(world.calls).toHaveLength(2);
	});

	it("uses manual redirect handling and refuses redirect responses", async () => {
		let redirect: RequestRedirect | undefined;
		let calls = 0;
		const transport = createAgent37Transport({
			fetchImpl: async (_input, init) => {
				calls += 1;
				redirect = init?.redirect;
				return new Response(null, {
					status: 302,
					headers: { location: "https://evil.example/v1/instances" },
				});
			},
		});
		await expect(transport(listRequest)).rejects.toMatchObject({
			name: "TransportGuardError",
			code: "TRANSPORT_REDIRECT_REFUSED",
		});
		expect(redirect).toBe("manual");
		expect(calls).toBe(1);
	});

	it("rejects streamed responses above the per-request byte bound", async () => {
		const transport = createAgent37Transport({
			fetchImpl: async () => new Response("x".repeat(200)),
		});
		await expect(
			transport({ ...listRequest, maxResponseBytes: 100 }),
		).rejects.toMatchObject({ code: "TRANSPORT_BODY_TOO_LARGE" });
	});

	it("rejects oversized request bodies before fetch", async () => {
		const world = pactWorld();
		const transport = createAgent37Transport({ fetchImpl: world.fetchImpl });
		await expect(
			transport({
				...execRequest,
				body: "x".repeat(AGENT37_MAX_REQUEST_BYTES + 1),
			}),
		).rejects.toThrow("request body exceeds");
		expect(world.calls).toHaveLength(0);
	});
});

describe("Agent37 transport retries", () => {
	it.each([
		[503, "no_capacity"],
		[409, "try_again"],
		[500, "internal_error"],
		[502, "provisioning_failed"],
	])("retries GET after %i %s with jitter", async (status, code) => {
		const world = pactWorld();
		const delays: number[] = [];
		const transport = createAgent37Transport({
			fetchImpl: replaceFirstAnswers(world, [providerError(status, code)]),
			retryBaseDelayMs: 100,
			random: () => 0.5,
			sleep: async (delay) => {
				delays.push(delay);
			},
		});
		expect((await transport(listRequest)).status).toBe(200);
		expect(world.calls).toHaveLength(2);
		expect(delays).toEqual([150]);
	});

	it("retries HEAD", async () => {
		let calls = 0;
		const transport = createAgent37Transport({
			fetchImpl: async () => {
				calls += 1;
				return new Response(null, { status: calls === 1 ? 500 : 200 });
			},
			sleep: async () => {},
		});
		expect((await transport({ ...listRequest, method: "HEAD" })).status).toBe(
			200,
		);
		expect(calls).toBe(2);
	});

	it("does not retry a revoked key's 401 invalid_api_key", async () => {
		const world = pactWorld();
		const transport = createAgent37Transport({
			fetchImpl: world.fetchImpl,
			sleep: async () => {
				throw new Error("unexpected retry");
			},
		});
		const response = await transport({
			...listRequest,
			headers: { authorization: `Bearer ${AGENT37_PACT_REVOKED_API_KEY}` },
		});
		expect(response.status).toBe(401);
		expect(JSON.parse(response.body)).toMatchObject({
			error: { code: "invalid_api_key" },
		});
		expect(world.calls).toHaveLength(1);
	});

	it.each([
		[429, "rate_limited"],
		[402, "insufficient_balance"],
		[409, "instance_limit_reached"],
		[400, "invalid_request"],
	])("does not retry %i %s", async (status, code) => {
		const world = pactWorld();
		const transport = createAgent37Transport({
			fetchImpl: replaceFirstAnswers(world, [providerError(status, code)]),
			sleep: async () => {
				throw new Error("unexpected retry");
			},
		});
		expect((await transport(listRequest)).status).toBe(status);
		expect(world.calls).toHaveLength(1);
	});

	it("never automatically replays a POST create refused with no_capacity", async () => {
		const world = pactWorld();
		const transport = createAgent37Transport({
			fetchImpl: world.fetchImpl,
			sleep: async () => {
				throw new Error("unexpected retry");
			},
		});
		const response = await transport({
			...listRequest,
			method: "POST",
			headers: {
				...listRequest.headers,
				"content-type": "application/json",
			},
			body: JSON.stringify({
				template: "agent37-ubuntu",
				type: "performance",
				region: "ap-south",
				resources: { cpu: 64, memory: 512, disk: 1000 },
			}),
		});
		expect(response.status).toBe(503);
		expect(JSON.parse(response.body)).toMatchObject({
			error: { code: "no_capacity" },
		});
		expect(world.calls).toHaveLength(1);
	});

	it("never automatically replays DELETE", async () => {
		const world = pactWorld();
		const transport = createAgent37Transport({
			fetchImpl: replaceFirstAnswers(world, [
				providerError(503, "no_capacity"),
			]),
			sleep: async () => {
				throw new Error("unexpected retry");
			},
		});
		const response = await transport({
			...listRequest,
			method: "DELETE",
			url: `https://api.agent37.com/v1/instances/${AGENT37_PACT_INSTANCE_ID}`,
		});
		expect(response.status).toBe(503);
		expect(world.calls).toHaveLength(1);
	});

	it("does not retry ambiguous network failures", async () => {
		let calls = 0;
		const transport = createAgent37Transport({
			fetchImpl: async () => {
				calls += 1;
				throw new Error("connection reset");
			},
		});
		await expect(transport(listRequest)).rejects.toThrow("connection reset");
		expect(calls).toBe(1);
	});

	it("honors numeric Retry-After", async () => {
		const world = pactWorld();
		const delays: number[] = [];
		const transport = createAgent37Transport({
			fetchImpl: replaceFirstAnswers(world, [
				providerError(503, "no_capacity", "2"),
			]),
			retryBaseDelayMs: 100,
			sleep: async (delay) => {
				delays.push(delay);
			},
		});
		expect((await transport(listRequest)).status).toBe(200);
		expect(delays).toEqual([2000]);
	});

	it("honors HTTP-date Retry-After with an injected clock", async () => {
		const world = pactWorld();
		const delays: number[] = [];
		const transport = createAgent37Transport({
			fetchImpl: replaceFirstAnswers(world, [
				providerError(503, "no_capacity", "Fri, 20 Nov 2026 00:00:03 GMT"),
			]),
			now: () => Date.parse("2026-11-20T00:00:00.000Z"),
			sleep: async (delay) => {
				delays.push(delay);
			},
		});
		expect((await transport(listRequest)).status).toBe(200);
		expect(delays).toEqual([3000]);
	});

	it("stops at the configured attempt bound", async () => {
		const world = pactWorld();
		const transport = createAgent37Transport({
			fetchImpl: replaceFirstAnswers(world, [
				providerError(503, "internal_error"),
				providerError(503, "internal_error"),
				providerError(503, "internal_error"),
			]),
			maxAttempts: 2,
			sleep: async () => {},
		});
		expect((await transport(listRequest)).status).toBe(503);
		expect(world.calls).toHaveLength(2);
	});

	it("caps each delay and the cumulative retry window", async () => {
		const world = pactWorld();
		const delays: number[] = [];
		const fault = providerError(503, "no_capacity", "600000");
		const transport = createAgent37Transport({
			fetchImpl: replaceFirstAnswers(world, [fault, fault, fault, fault]),
			maxAttempts: 4,
			sleep: async (delay) => {
				delays.push(delay);
			},
		});
		expect((await transport(listRequest)).status).toBe(503);
		expect(world.calls).toHaveLength(2);
		expect(delays).toEqual([905000]);
	});
});

describe("Agent37 transport against the hand-authored pact: negative control", () => {
	it("reports a request carrying a key the pact does not record", async () => {
		const world = pactBackedTransport(AGENT37_SANDBOX_API_PACT);
		const transport = createAgent37Transport({ fetchImpl: world.fetchImpl });
		await transport({
			...listRequest,
			headers: { authorization: `Bearer ${generateAgent37TestApiKey()}` },
		});
		expect(world.countUnmatched()).toBe(0);
		expect(world.fidelityViolations()).toMatchObject([
			{ kind: "header-mismatch", method: "GET", path: "/v1/instances" },
		]);
	});
});
