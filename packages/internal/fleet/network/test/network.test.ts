import { parseTenantId } from "@hobo/core";
import { describe, expect, it } from "vitest";
import pact from "../contracts/managed-dns.pact.json" with { type: "json" };
import {
	assertLocalNamedEndpointBackend,
	createMemoryDnsProvider,
	createPublicDnsManager,
	parseConnectivityConfig,
} from "../src/index.js";

describe("independently supplied network providers", () => {
	it("preserves custom DNS and overlay ids", () => {
		const config = parseConnectivityConfig({
			overlay: { provider: "campus-mesh" },
			dns: { public: { provider: "lab-dns" } },
		});
		expect(config.overlay.provider).toBe("campus-mesh");
		expect(config.dns.public.provider).toBe("lab-dns");
	});
	it("reconciles through an injected provider only for explicitly trusted gateways", async () => {
		const applied: string[] = [];
		const provider = {
			kind: "lab-dns",
			async upsert() {
				applied.push("upsert");
			},
			async remove() {},
			async list() {
				return [];
			},
		};
		const config = {
			managedBy: "hobo",
			provider: provider.kind,
			zone: "lab.test",
		} as const;
		const input = {
			tenantId: parseTenantId("lab"),
			hostname: "service.lab.test",
			gatewayHostname: "edge.gateway.test",
		};
		await expect(
			createPublicDnsManager({ config, provider }).reconcileEntrypoint(input),
		).rejects.toThrow("authenticated gateway");
		const manager = createPublicDnsManager({
			config: { ...config, allowedGatewaySuffixes: [".gateway.test"] },
			provider,
		});
		expect(await manager.reconcileEntrypoint(input)).toMatchObject({
			applied: true,
			suggested: { content: input.gatewayHostname },
		});
		expect(applied).toEqual(["upsert"]);
	});
});

describe("managed DNS contract", () => {
	it.each(pact.interactions)("$description", async ({ request, response }) => {
		const {
			tenantId,
			zone,
			hostname,
			gatewayHostname,
			allowedGatewaySuffixes,
		} = request.contents.content;
		const provider = createMemoryDnsProvider();
		const manager = createPublicDnsManager({
			config: {
				managedBy: "hobo",
				provider: provider.kind,
				zone,
				allowedGatewaySuffixes,
			},
			provider,
		});
		const tenant = parseTenantId(tenantId);
		const actual = await manager.reconcileEntrypoint({
			tenantId: tenant,
			hostname,
			gatewayHostname,
		});
		expect(actual).toEqual(response[0]?.contents.content);
		expect(await provider.list(tenant, zone)).toEqual([actual.suggested]);
		expect(await provider.list(parseTenantId("another-tenant"), zone)).toEqual(
			[],
		);
	});
});

describe("local air-gap", () => {
	const local = (resourceEnv?: string) => {
		const request: Parameters<typeof assertLocalNamedEndpointBackend>[0] = {
			mode: "local",
			backendUrl: "http://127.0.0.1:3000",
		};
		return assertLocalNamedEndpointBackend(
			resourceEnv === undefined ? request : { ...request, resourceEnv },
		);
	};

	it("binds a loopback backend for a local or unstated env", () => {
		expect(local().ok).toBe(true);
		expect(local("local").ok).toBe(true);
		expect(local("local-dev").ok).toBe(true);
	});

	it("refuses a resource whose env it does not recognise", () => {
		expect(local("prdo")).toMatchObject({
			ok: false,
			code: "local-airgap-env",
		});
		expect(local("production")).toMatchObject({
			ok: false,
			code: "local-airgap-env",
		});
	});
});
