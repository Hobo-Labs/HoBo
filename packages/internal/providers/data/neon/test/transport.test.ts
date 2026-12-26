import { afterEach, describe, expect, it } from "vitest";

import type { NeonProviderError } from "../src/errors.js";
import {
	assertAllowedEndpoint,
	createFetchTransport,
	createGuardedTransport,
	DEFAULT_TRANSPORT_POLICY,
} from "../src/transport.js";
import {
	createStubTransport,
	FIXTURE_IDENTITY,
	neonApi,
	verifyNeonApisHonouredPact,
} from "./harness.js";

afterEach(verifyNeonApisHonouredPact);

const OBSERVE_URL = `https://claimable.neon.tech/v1/projects/${FIXTURE_IDENTITY.projectId}/credentials`;

describe("assertAllowedEndpoint", () => {
	it("accepts the documented official endpoint", () => {
		const url = assertAllowedEndpoint(
			"https://claimable.neon.tech/v1/agent/identity",
			DEFAULT_TRANSPORT_POLICY,
		);
		expect(url.hostname).toBe("claimable.neon.tech");
	});

	it.each([
		["http://claimable.neon.tech/v1/agent/identity", /https/u],
		[
			"https://claimable.neon.tech.attacker.example/v1/agent/identity",
			/allowlisted/u,
		],
		["https://user:pass@claimable.neon.tech/v1/agent/identity", /userinfo/u],
		[
			"https://claimable.neon.tech:8443/v1/agent/identity",
			/default https port/u,
		],
		["https://claimable.neon.tech/internal/debug", /allowlisted/u],
	])("rejects %s", (url, message) => {
		expect(() =>
			assertAllowedEndpoint(url, DEFAULT_TRANSPORT_POLICY),
		).toThrowError(message);
	});
});

describe("createGuardedTransport", () => {
	it("refuses to follow a redirect to another host", async () => {
		const transport = createGuardedTransport(
			createStubTransport([
				{
					status: 302,
					body: "",
					headers: { location: "https://attacker.example/v1/agent/identity" },
				},
			]),
		);
		await expect(
			transport.request({
				method: "POST",
				url: "https://claimable.neon.tech/v1/agent/identity",
				headers: {},
				timeoutMs: 1000,
				maxResponseBytes: 1024,
			}),
		).rejects.toThrowError(/never follows/u);
	});

	it("caps the response body", async () => {
		const transport = createGuardedTransport(
			createStubTransport([{ status: 200, body: "x".repeat(4096) }]),
			{ ...DEFAULT_TRANSPORT_POLICY, maxResponseBytes: 512 },
		);
		await expect(
			transport.request({
				method: "GET",
				url: "https://claimable.neon.tech/v1/projects/x/claim",
				headers: {},
				timeoutMs: 1000,
				maxResponseBytes: 512,
			}),
		).rejects.toThrowError(/exceeded the 512 byte cap/u);
	});

	it("refuses a request that asks for more than the policy cap", async () => {
		const inner = neonApi();
		const transport = createGuardedTransport(inner.transport, {
			...DEFAULT_TRANSPORT_POLICY,
			maxResponseBytes: 512,
		});
		await expect(
			transport.request({
				method: "GET",
				url: OBSERVE_URL,
				headers: { authorization: "Bearer fixture-access-token" },
				timeoutMs: 1000,
				maxResponseBytes: 4096,
			}),
		).rejects.toThrowError(/exceeds the policy cap/u);
		expect(inner.requests).toHaveLength(0);
	});

	it("rejects an over-large declared content-length before reading further", async () => {
		const transport = createGuardedTransport(
			createStubTransport([
				{ status: 200, body: "{}", headers: { "content-length": "1048576" } },
			]),
		);
		await expect(
			transport.request({
				method: "GET",
				url: "https://claimable.neon.tech/v1/projects/x/claim",
				headers: {},
				timeoutMs: 1000,
				maxResponseBytes: 1024,
			}),
		).rejects.toThrowError(/over the/u);
	});

	it("refuses a caller timeout above the policy ceiling instead of clamping", async () => {
		const inner = neonApi();
		const transport = createGuardedTransport(inner.transport, {
			...DEFAULT_TRANSPORT_POLICY,
			timeoutMs: 2000,
		});
		await expect(
			transport.request({
				method: "GET",
				url: OBSERVE_URL,
				headers: { authorization: "Bearer fixture-access-token" },
				timeoutMs: 10 * 60 * 1000,
				maxResponseBytes: 1024,
			}),
		).rejects.toThrowError(/exceeds the policy cap/u);
		expect(inner.requests).toHaveLength(0);
	});

	it("passes a within-policy timeout through untouched", async () => {
		const inner = neonApi();
		const transport = createGuardedTransport(inner.transport, {
			...DEFAULT_TRANSPORT_POLICY,
			timeoutMs: 2000,
		});
		await transport.request({
			method: "GET",
			url: OBSERVE_URL,
			headers: { authorization: "Bearer fixture-access-token" },
			timeoutMs: 1500,
			maxResponseBytes: 1024,
		});
		expect(inner.requests[0]?.timeoutMs).toBe(1500);
	});
});

describe("createFetchTransport", () => {
	it("uses only the injected fetch and never follows redirects", async () => {
		const api = neonApi();
		const calls: RequestInit[] = [];
		const fetchImpl: typeof globalThis.fetch = async (input, init) => {
			calls.push(init ?? {});
			return await api.fetchImpl(input, init);
		};
		const transport = createFetchTransport({ fetchImpl });
		const response = await transport.request({
			method: "GET",
			url: OBSERVE_URL,
			headers: {
				accept: "application/json",
				authorization: "Bearer fixture-access-token",
			},
			timeoutMs: 1000,
			maxResponseBytes: 1024,
		});
		expect(response.status).toBe(200);
		expect(JSON.parse(response.body)).toMatchObject({
			project_id: FIXTURE_IDENTITY.projectId,
		});
		expect(calls[0]?.redirect).toBe("manual");
		expect(api.gets).toHaveLength(1);
	});

	it("reports a dropped request as ambiguous, never as a failure to create", async () => {
		const api = neonApi({ faults: [{ at: 0, fault: "network-error" }] });
		const transport = createFetchTransport({ fetchImpl: api.fetchImpl });
		try {
			await transport.request({
				method: "POST",
				url: "https://claimable.neon.tech/v1/agent/identity",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					type: "anonymous",
					capabilities: ["postgres"],
					source: "hobo-test",
				}),
				timeoutMs: 50,
				maxResponseBytes: 1024,
			});
			expect.unreachable("a dropped request must throw");
		} catch (error) {
			expect((error as NeonProviderError).code).toBe(
				"PROVIDER_OPERATION_AMBIGUOUS",
			);
		}
	});
});
