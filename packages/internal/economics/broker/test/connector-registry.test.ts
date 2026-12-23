import { BROKER_CONNECTOR_DEFINITIONS } from "@hobo/cloud-catalog/broker";
import { describe, expect, it } from "vitest";

import { createBroker } from "../src/broker.js";
import {
	type BrokerConnectorDefinition,
	createConnectorRegistry as createRegistry,
	foldConnectorRegistry,
	parseConnectorConfig as parseConfig,
} from "../src/connector-registry.js";
import { BROKER_EVENTS } from "../src/events.js";
import { BrokerParseError } from "../src/policies.js";
import type { BrokerCatalog } from "../src/types.js";

const parseConnectorConfig = (config: Parameters<typeof parseConfig>[0]) =>
	parseConfig(config, BROKER_CONNECTOR_DEFINITIONS);
const createConnectorRegistry = (initial: readonly unknown[] = []) =>
	createRegistry(initial, BROKER_CONNECTOR_DEFINITIONS);
const teamRunner: BrokerConnectorDefinition = {
	id: "team-runner",
	origin: null,
	auth: { protocol: "credential-ref" },
	capabilities: [],
	requiredSettings: ["region"],
};

describe("parseConnectorConfig", () => {
	it("accepts an independent connector only when its definition is installed", () => {
		const input = {
			id: "lab",
			kind: "team-runner",
			displayName: "Team runner",
			settings: { region: "north" },
		};
		expect(() => createRegistry().register(input)).toThrow(
			/no registered connector definition/u,
		);
		const registry = createRegistry([], [teamRunner]);
		expect(registry.register(input).connector.kind).toBe("team-runner");
		expect(() => registry.register({ ...input, settings: {} })).toThrow(
			/connector-settings-missing/u,
		);
	});

	it("keeps a __proto__ setting as data", () => {
		const connector = parseConfig(
			{
				id: "lab",
				kind: "team-runner",
				displayName: "Team runner",
				settings: JSON.parse('{"__proto__":"x","region":"north"}'),
			},
			[teamRunner],
		);
		expect(Object.entries(connector.settings)).toEqual([
			["__proto__", "x"],
			["region", "north"],
		]);
	});

	it("parses each well-known connector kind with its required settings", () => {
		const githubApp = parseConnectorConfig({
			id: "conn-github",
			kind: "github-app",
			displayName: "HoBo GitHub App",
			settings: { appId: "12345", installationId: "678" },
			credentialRef: "token-broker://github-app/hobo",
		});
		expect(githubApp.kind).toBe("github-app");
		expect(githubApp.enabled).toBe(true);

		expect(
			parseConnectorConfig({
				id: "conn-pulumi",
				kind: "pulumi",
				displayName: "Pulumi",
				settings: { organization: "acme" },
			}).kind,
		).toBe("pulumi");
		expect(
			parseConnectorConfig({
				id: "conn-azure",
				kind: "azure",
				displayName: "Azure",
				settings: { subscriptionId: "sub-1", tenantId: "ten-1" },
			}).kind,
		).toBe("azure");
		expect(
			parseConnectorConfig({
				id: "conn-vercel",
				kind: "vercel",
				displayName: "Vercel",
				settings: { teamId: "team-1" },
			}).kind,
		).toBe("vercel");
		expect(
			parseConnectorConfig({
				id: "conn-cf",
				kind: "cloudflare",
				displayName: "Cloudflare",
				settings: { accountId: "acct-1" },
			}).kind,
		).toBe("cloudflare");
		expect(
			parseConnectorConfig({
				id: "agent37-ci",
				kind: "agent37",
				displayName: "Agent37 CI",
				settings: {
					workspaceId: "ws_example",
					apiOrigin: "https://api.agent37.com",
					execOrigin: "https://sandbox.agent37.app",
				},
				credentialRef: "secret-store:ci/AGENT37_API_KEY",
			}),
		).toMatchObject({
			kind: "agent37",
			settings: { workspaceId: "ws_example" },
			credentialRef: "secret-store:ci/AGENT37_API_KEY",
		});
	});

	it.each(
		Object.entries({
			apiOrigin: "api.agent37.com",
			execOrigin: "sandbox.agent37.app",
		}),
	)(
		"restricts Agent37 %s to its credentialed HTTPS origin",
		(setting, host) => {
			for (const value of [
				"not-a-url",
				`http://${host}`,
				"https://attacker.example.com",
				`https://api-key@example.com@${host}`,
				`https://${host}/v1`,
				`https://${host}/?token=secret`,
				`https://${host}/#secret`,
				null,
				{ host },
			]) {
				expect(() =>
					parseConnectorConfig({
						id: "agent37-ci",
						kind: "agent37",
						displayName: "Agent37 CI",
						settings: { workspaceId: "ws_example", [setting]: value },
					}),
				).toThrow(/invalid-connector-origin/);
			}
		},
	);

	it("refuses unknown kinds and missing required settings", () => {
		expect(() =>
			parseConnectorConfig({
				id: "conn-x",
				kind: "smoke-signals",
				displayName: "Nope",
			}),
		).toThrow(BrokerParseError);
		expect(() =>
			parseConnectorConfig({
				id: "conn-github",
				kind: "github-app",
				displayName: "HoBo GitHub App",
				settings: { appId: "12345" },
			}),
		).toThrow(/connector-settings-missing/);
		for (const settings of [{}, { workspaceId: "" }, { workspaceId: 37 }]) {
			expect(() =>
				parseConnectorConfig({
					id: "agent37-ci",
					kind: "agent37",
					displayName: "Agent37 CI",
					settings,
				}),
			).toThrow(
				/connector-settings-missing: agent37 requires settings workspaceId/,
			);
		}
	});
});

describe("createConnectorRegistry", () => {
	it("registers, disables, and reports missing kinds", async () => {
		const registry = createConnectorRegistry();
		const { event } = registry.register({
			id: "conn-github",
			kind: "github-app",
			displayName: "HoBo GitHub App",
			settings: { appId: "12345", installationId: "678" },
		});
		expect(event.type).toBe(BROKER_EVENTS.ConnectorRegistered);
		expect(registry.byKind("github-app")).toHaveLength(1);
		expect(registry.missingKinds(["github-app", "vercel"])).toEqual(["vercel"]);

		const disabled = registry.disable("conn-github");
		expect(disabled.type).toBe(BROKER_EVENTS.ConnectorDisabled);
		expect(registry.byKind("github-app")).toHaveLength(0);
		expect(registry.missingKinds(["github-app"])).toEqual(["github-app"]);
	});

	it("lists connectors in registration order and keeps a disabled one in place", () => {
		const registry = createConnectorRegistry([
			{ id: "conn-z", kind: "custom", displayName: "Zeta" },
			{ id: "conn-a", kind: "custom", displayName: "Alpha" },
		]);
		registry.disable("conn-z");
		expect(registry.list().map(({ id, enabled }) => [id, enabled])).toEqual([
			["conn-z", false],
			["conn-a", true],
		]);
	});

	it("refuses a second connector with the same id, in config or later", () => {
		const connector = { id: "conn", kind: "custom", displayName: "First" };
		const duplicate = /connector-duplicate: conn is already registered/u;
		expect(() => createConnectorRegistry([connector, connector])).toThrow(
			duplicate,
		);
		const registry = createConnectorRegistry([connector]);
		expect(() =>
			registry.register({ ...connector, displayName: "Second" }),
		).toThrow(duplicate);
		expect(registry.list()[0]?.displayName).toBe("First");
	});

	it("registers a disabled connector again, and the fold agrees", () => {
		const registry = createConnectorRegistry();
		const connector = { id: "conn", kind: "custom", displayName: "First" };
		const events = [
			registry.register(connector).event,
			registry.disable("conn"),
			registry.register({ ...connector, displayName: "Second" }).event,
		];
		expect(registry.list()).toMatchObject([
			{ id: "conn", displayName: "Second", enabled: true },
		]);
		expect(foldConnectorRegistry(events)).toMatchObject([
			{ connectorId: "conn", enabled: true },
		]);
	});

	it("folds registration facts back into the read model from zero", async () => {
		const registry = createConnectorRegistry();
		const first = registry.register({
			id: "conn-github",
			kind: "github-app",
			displayName: "HoBo GitHub App",
			settings: { appId: "12345", installationId: "678" },
		});
		const second = registry.register({
			id: "conn-cf",
			kind: "cloudflare",
			displayName: "Cloudflare",
			settings: { accountId: "acct-1" },
		});
		const disabled = registry.disable("conn-cf");

		const rows = foldConnectorRegistry([first.event, second.event, disabled]);
		const byId = new Map(rows.map((row) => [row.connectorId, row]));
		expect(byId.get("conn-github")?.enabled).toBe(true);
		expect(byId.get("conn-cf")?.enabled).toBe(false);
	});

	it("satisfies the broker's required-connector gate once registered", async () => {
		const catalog: BrokerCatalog = {
			catalogHash: "sha256:catalog-min",
			definitions: () => [
				{
					id: "@hobo/cloud-cloudflare:hobo:http-service",
					providerId: "@hobo/cloud-cloudflare",
					port: "hobo:http-service",
					features: [],
					regions: ["us-east-1"],
					cost: { sku: "cf-svc", unit: "hour", marginalPrice: "0.02" },
					satisfies: (req) =>
						req.port === "hobo:http-service"
							? { kind: "full" }
							: { kind: "none" },
				},
			],
		};
		const connectors = createConnectorRegistry([
			{
				id: "conn-cf",
				kind: "cloudflare",
				displayName: "Cloudflare",
				settings: { accountId: "acct-1" },
			},
		]);
		const broker = createBroker({
			trustCallerEstimates: true,
			stationId: "station:test",
			railHash:
				"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
			policies: {
				schemaVersion: "hobo.broker/v1",
				brokerId: "broker:yard-1",
				placementPolicies: [
					{ id: "pp-bindle", scopeKind: "bindle", objective: "min-cost" },
				],
				billing: {
					quota: "deployments/day",
					quotaUsed: 0,
					quotaLimit: 10,
					budgetUsd: 100,
					spendCapUsd: 50,
				},
				delivery: { reconcilerMode: "conductor", syncMode: "manual" },
				requiredConnectorKinds: ["cloudflare"],
			},
			catalog,
			connectors,
		});
		const result = await broker.resolve({
			schemaVersion: "hobo.broker/v1",
			requestId: "req-conn",
			scope: { bindleId: "bindle:site" },
			requirements: [{ resourceId: "api", port: "hobo:http-service" }],
			spendEstimateUsd: 1,
		});
		expect(result.outcome).toBe("resolved");
	});
});
