import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseManifest } from "@hobo/bindles";
import {
	createInProcessCredentialBroker,
	createInProcessExecutor,
	type DeploymentQuotaAuthority,
	type PlannerRegistry,
	parseRecoveryEvidence,
} from "@hobo/control-plane";
import { createInMemoryActorHost } from "@hobo/data-cqrs";
import { createRuntimeLocalEventStore } from "@hobo/runtime-local";
import { expect, it, onTestFinished } from "vitest";
import { createYardClient, type YardSession } from "../src/index.js";

const session: YardSession = {
	tenant: "acme",
	principal: { kind: "user", id: "user:alice" },
	token: "session",
	issuedAt: "2026-12-01T00:00:00.000Z",
};

const bindle = parseManifest({
	schema: "hobo.manifest/v1",
	componentHost: { kind: "wasmtime", version: "1.0.0" },
	resources: { sessions: { type: "data.v1", port: "kv" } },
});

const registry: PlannerRegistry = {
	catalogHash: "sha256:test",
	providers: () => ["self"],
	definitions: () => [
		{
			port: "kv",
			id: "kv",
			providerId: "self",
			features: [],
			regions: ["eu"],
			specificity: 1,
			priority: 1,
			cost: {
				sku: "local",
				marginalPrice: "0",
				unit: "hour",
				pricingStatus: "verified-zero",
			},
			satisfies: () => ({ kind: "full" }),
		},
	],
};

function refused(code: string): Error {
	return Object.assign(new Error(code), { code });
}

function oneDeployment() {
	const held = new Set<string>();
	const released = new Set<string>();
	const outage = { active: false };
	const quota: DeploymentQuotaAuthority = {
		async claim({ claimKey }) {
			if (released.has(claimKey)) throw refused("claim-released");
			if (!held.has(claimKey) && held.size === 1)
				throw refused("limit-reached");
			held.add(claimKey);
			return {};
		},
		async release({ claimKey }) {
			if (outage.active) throw refused("unavailable");
			if (!held.has(claimKey) && !released.has(claimKey))
				throw refused("claim-unknown");
			released.add(claimKey);
			return { kind: held.delete(claimKey) ? "released" : "existing" };
		},
	};
	return { quota, outage };
}

function yard(tenantQuota: DeploymentQuotaAuthority, refusedApply?: string) {
	const dataDir = mkdtempSync(join(tmpdir(), "hobo-yard-quota-"));
	const store = createRuntimeLocalEventStore({ dataDir });
	onTestFinished(() => {
		store.close();
		rmSync(dataDir, { recursive: true, force: true });
	});
	const live = new Set<string>();
	const provider = createInProcessExecutor({
		iac: {
			id: "local",
			preview: async () => ({ summary: "one change", changes: 1 }),
			apply: async ({ deploymentId }) => {
				live.add(deploymentId);
				return {};
			},
			destroy: async ({ deploymentId }) => {
				live.delete(deploymentId);
			},
			refresh: async () => ({ drift: false, observed: {} }),
		},
	});
	const client = createYardClient({
		deployment: { kind: "cloud" },
		store,
		actorHost: createInMemoryActorHost(),
		registry,
		tenantQuota,
		broker: createInProcessCredentialBroker(),
		executor: {
			...provider,
			run(program, credential) {
				return provider.run(
					program,
					credential,
					program.deploymentId === refusedApply && program.action === "apply"
						? { egressAttempts: [{ target: "https://outside.invalid" }] }
						: {},
				);
			},
		},
	});
	return {
		live,
		up: (deploymentId: string) => client.up(bindle, { deploymentId, session }),
		down: (deploymentId: string) =>
			client.down(bindle, {
				deploymentId,
				session,
				recoveryEvidence: [
					parseRecoveryEvidence({
						resourceId: "sessions",
						statement: "waiver:test data",
					}),
				],
			}),
	};
}

const LIMITED = {
	status: "rejected",
	remediations: [{ code: "quota.limit-reached" }],
};

it("refuses a deployment past the tenant's limit until another is taken down", async () => {
	const { live, up, down } = yard(oneDeployment().quota);
	expect((await up("web")).status).toBe("deployed");
	expect((await up("web")).status).toBe("deployed");
	expect(await up("api")).toMatchObject(LIMITED);
	expect([...live]).toEqual(["web"]);

	expect((await down("web")).status).toBe("destroyed");
	expect((await up("api")).status).toBe("deployed");
	expect(await up("web")).toMatchObject(LIMITED);
	expect([...live]).toEqual(["api"]);
});

it("reports a unit it could not return, and returns it when down runs again", async () => {
	const { quota, outage } = oneDeployment();
	const { up, down } = yard(quota);
	await up("web");
	outage.active = true;
	await expect(down("web")).rejects.toThrow("unavailable");
	outage.active = false;
	expect((await down("web")).status).toBe("destroyed");
	expect((await up("api")).status).toBe("deployed");
});

it("returns the quota unit when a fatal first apply rolls back automatically", async () => {
	const { live, up } = yard(oneDeployment().quota, "web");
	expect((await up("web")).status).toBe("rolled-back");
	expect(live.size).toBe(0);
	expect((await up("api")).status).toBe("deployed");
	expect([...live]).toEqual(["api"]);
});
