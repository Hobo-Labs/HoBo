import {
	type HttpTransport,
	parseResolveRequest,
	type TransportResponse,
} from "@hobo/core";
import type { JsonValue } from "@hobo/core/json";
import { afterEach, describe, expect, it } from "vitest";
import {
	createHostingerProvider,
	HOSTINGER_VPS_PRODUCT_ID,
	hostingerResolvers,
} from "../src/index.js";
import {
	finishedHostingerApiWorlds,
	hostingerApiWorld,
} from "./support/pact-hostinger-api.js";

afterEach(() => {
	for (const finished of finishedHostingerApiWorlds()) {
		expect(finished.countUnmatched()).toBe(0);
		expect(finished.fidelityViolations()).toEqual([]);
	}
});

const resolver = hostingerResolvers({
	resolveCredential: async () => "fakehostingeraccounttoken0123456789abcd",
}).find((item) => item.productId === HOSTINGER_VPS_PRODUCT_ID);
if (!resolver) throw new Error("VPS resolver missing");
const request = parseResolveRequest({
	ref: {
		slot: "service",
		productId: HOSTINGER_VPS_PRODUCT_ID,
		logicalId: "api-1",
		physicalId: "12345",
	},
	desired: { name: "api-1" },
	credentialRef: "owner://HOSTINGER_API_TOKEN",
});
const json = (status: number, value: JsonValue): TransportResponse => ({
	status,
	headers: {},
	body: JSON.stringify(value),
});

function answeringAfterThePact(
	states: readonly string[],
	answer: (path: string) => TransportResponse,
): HttpTransport {
	const api = hostingerApiWorld(states);
	return async (call) => {
		await api.transport(call);
		return answer(new URL(call.url).pathname);
	};
}

describe("purchased hosting identity and readiness", () => {
	it("does not substitute an incomplete paginated list for authoritative absence", async () => {
		const unpinned = parseResolveRequest({
			...request,
			ref: {
				slot: "service",
				productId: HOSTINGER_VPS_PRODUCT_ID,
				logicalId: "api-1",
			},
		});
		const transport = answeringAfterThePact(["vps empty"], () =>
			json(200, {
				data: [],
				links: {
					next: "https://developers.hostinger.com/api/vps/v1/virtual-machines?page=2",
				},
			}),
		);
		await expect(resolver.read?.(unpinned, transport)).rejects.toThrow(
			/partial listing/i,
		);
	});
	it("does not turn an unsupported billing cancellation into retirement", async () => {
		const api = hostingerApiWorld(["vps api-1 running"]);
		await expect(resolver.delete(request, api.transport)).rejects.toThrow(
			/billing|paid plan/i,
		);
		expect((await resolver.read?.(request, api.transport))?.physicalId).toBe(
			"12345",
		);
		expect(api.requests.every((call) => call.method === "GET")).toBe(true);
	});
	it("does not certify an included database as an independently free hosting plan", () => {
		const provider = createHostingerProvider();
		const database = provider.capabilities.find(
			(item) => item.port === "database",
		);
		if (!database) throw new Error("database capability missing");
		expect(database.estimateCost({ port: "database" }).pricingStatus).toBe(
			"unknown",
		);
	});
	it("reads a renamed purchased VPS by its physical identity", async () => {
		const api = hostingerApiWorld(["vps api-1 renamed"]);
		expect((await resolver.read?.(request, api.transport))?.physicalId).toBe(
			"12345",
		);
		expect(api.requests.map((call) => new URL(call.url).pathname)).toEqual([
			"/api/vps/v1/virtual-machines/12345",
		]);
	});
	it("does not adopt a replacement name after a pinned VPS disappears", async () => {
		const transport = answeringAfterThePact(["vps api-1 running"], (path) =>
			path.endsWith("/12345")
				? json(404, {})
				: json(200, [{ id: 18, hostname: "api-1", state: "running" }]),
		);
		expect(await resolver.read?.(request, transport)).toBeUndefined();
		await expect(resolver.reconcile(request, transport)).rejects.toThrow(
			/physical|pinned/i,
		);
	});
	it("rejects the wrong resource on an exact-ID response", async () => {
		const transport = answeringAfterThePact(["vps api-1 running"], () =>
			json(200, {
				id: 18,
				hostname: "api-1",
				state: "running",
				data: [{ id: 18, hostname: "api-1", state: "running" }],
			}),
		);
		await expect(resolver.read?.(request, transport)).rejects.toThrow(
			/identity|physical/i,
		);
	});
	it.each([
		["creating", "vps api-1 creating"],
		["running", "vps api-1 running"],
		["stopped", "vps api-1 stopped"],
	])(
		"requires positive running state before confirmation: %s",
		async (state, providerState) => {
			const api = hostingerApiWorld([providerState]);
			const result = await resolver.read?.(request, api.transport);
			expect(result?.outputs.ready).toBe(state === "running");
			expect(result?.outputs.operationConfirmed).toBe(state === "running");
		},
	);
	it("does not confirm a state Hostinger does not document", async () => {
		const transport = answeringAfterThePact(["vps api-1 running"], () =>
			json(200, { id: 12345, hostname: "api-1", state: "unknown" }),
		);
		const result = await resolver.read?.(request, transport);
		expect(result?.outputs.ready).toBe(false);
		expect(result?.outputs.operationConfirmed).toBe(false);
	});
	it("reports a request the pact does not record as a fidelity violation", async () => {
		const api = hostingerApiWorld(["vps api-1 running"]);
		const stranger = hostingerResolvers({
			resolveCredential: async () => "unrecordedhostingertoken0123456789abcdef",
		}).find((item) => item.productId === HOSTINGER_VPS_PRODUCT_ID);
		await stranger?.read?.(request, api.transport);
		expect(finishedHostingerApiWorlds()[0]?.fidelityViolations()).toEqual([
			expect.objectContaining({ kind: "header-mismatch", method: "GET" }),
		]);
	});
});
