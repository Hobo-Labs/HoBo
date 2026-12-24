import { parseManifest } from "@hobo/bindles";
import {
	createInProcessCredentialBroker,
	createInProcessExecutor,
	type DeploymentPlan,
	deploy,
	type PlannerRegistry,
	releaseDeploymentQuota,
	runCompensation,
	runOrchestrator,
} from "@hobo/control-plane";
import { createInMemoryActorHost } from "@hobo/data-cqrs";
import { createPostgresEventStore } from "@hobo/data-eventstore-postgres";
import { createPostgresTenantQuotaAuthority } from "@hobo/economics-broker";
import { afterAll, describe, expect, it } from "vitest";
import { database, dropDatabases, poolOf, SERVER } from "./support/postgres.js";

afterAll(dropDatabases);

const ALICE = { kind: "user", id: "user:alice@example.test" } as const;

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
			satisfies: ({ port }) =>
				port === "kv" ? { kind: "full" } : { kind: "none" },
		},
	],
};

const bindle = parseManifest({
	schema: "hobo.manifest/v1",
	componentHost: { kind: "wasmtime", version: "1.0.0" },
	resources: { sessions: { type: "data.v1", port: "kv" } },
});

describe.skipIf(SERVER === "")("tenant deployment quota on PostgreSQL", () => {
	it("limits each tenant across two hosts and frees a unit only after teardown", {
		timeout: 60_000,
	}, async () => {
		const ledger = await database("quota");
		const journal = await database("journal");
		const actorHost = createInMemoryActorHost();
		const pools = [ledger, ledger].map((member) => poolOf(member, "public"));
		const live = new Set<string>();
		const executor = createInProcessExecutor({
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
		const stores = pools.map(() =>
			createPostgresEventStore({
				config: { connectionString: journal.connectionString, poolSize: 4 },
			}),
		);
		const [first, second] = pools.map((pool, host) => {
			const store = stores[host];
			if (!store) throw new Error("each host needs its own journal store");
			const tenantQuota = createPostgresTenantQuotaAuthority({ pool });
			const deps = {
				store,
				actorHost,
				registry,
				tenantQuota,
				executor,
				broker: createInProcessCredentialBroker(),
			};
			return {
				tenantQuota,
				up: (tenant: string, deploymentId: string) =>
					deploy(deps, { deploymentId, bindle }, { tenant, actor: ALICE }),
				run: (tenant: string, deploymentId: string, plan: DeploymentPlan) =>
					runOrchestrator(deps, plan, deploymentId, { tenant, actor: ALICE }),
				down: (tenant: string, deploymentId: string, plan: DeploymentPlan) =>
					runCompensation(
						deps,
						plan,
						deploymentId,
						{ resourceId: "sessions", reason: "operator-requested teardown" },
						{ tenant, actor: ALICE },
					),
				release: (tenant: string, deploymentId: string) =>
					releaseDeploymentQuota(deps, { tenant, deploymentId }),
			};
		});
		if (!first || !second) throw new Error("two hosts are required");
		const used = async (tenant: string) =>
			(await first.tenantQuota.readUsage(tenant))?.resources.find(
				({ kind }) => kind === "deployments",
			)?.usedUnits;
		try {
			for (const tenantId of ["acme", "globex"])
				await first.tenantQuota.setLimit({
					tenantId,
					kind: "deployments",
					maxUnits: 1,
					expectedRevision: 0,
				});

			const raced = await Promise.allSettled([
				first.up("acme", "web"),
				second.up("acme", "api"),
			]);
			const refused = raced.flatMap((result) =>
				result.status === "rejected" ? [result.reason] : [],
			);
			expect(refused).toMatchObject([
				{ code: "gateway.quota-denied", reason: "limit-reached" },
			]);
			expect((await first.up("globex", "shop")).status).toBe("planned");

			const [winner, loser] =
				raced[0].status === "fulfilled" ? ["web", "api"] : ["api", "web"];
			const planned = await second.up("acme", winner);
			if (planned.status !== "planned") throw new Error(planned.reason);
			expect((await second.run("acme", winner, planned.plan)).status).toBe(
				"deployed",
			);
			await second.release("acme", winner);
			expect(await used("acme")).toBe(1);

			expect((await first.down("acme", winner, planned.plan)).status).toBe(
				"rolled-back",
			);
			await first.release("acme", winner);
			expect(await used("acme")).toBe(0);
			expect((await second.up("acme", loser)).status).toBe("planned");

			await expect(
				first.run("acme", winner, planned.plan),
			).rejects.toMatchObject({ code: "gateway.quota-denied" });
			expect([...live]).toEqual([]);
			expect(await used("globex")).toBe(1);
		} finally {
			await Promise.all(stores.map((store) => store.end()));
			await Promise.all(pools.map((pool) => pool.end()));
		}
	});
});
