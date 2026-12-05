import { parseTenantId } from "@hobo/core";
import { describe, expect, it } from "vitest";
import pact from "../contracts/managed-dns.pact.json" with { type: "json" };
import {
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
