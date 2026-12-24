import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseManifest } from "@hobo/bindles";
import {
	createInProcessCredentialBroker,
	createInProcessExecutor,
	type PlannerRegistry,
	parseRecoveryEvidence,
} from "@hobo/control-plane";
import { createInMemoryActorHost } from "@hobo/data-cqrs";
import { createRuntimeLocalEventStore } from "@hobo/runtime-local";
import { expect, it, onTestFinished, vi } from "vitest";
import {
	createYardClient,
	type ObservedOutcome,
	type OutcomeRecovery,
	type YardRuntime,
	type YardSession,
} from "../src/index.js";

const session: YardSession = {
	tenant: "acme",
	principal: { kind: "user", id: "user:alice" },
	token: "session",
	issuedAt: "2026-12-01T00:00:00.000Z",
};
const bindle = parseManifest({
	schema: "hobo.manifest/v1",
	componentHost: { kind: "wasmtime", version: "1.0.0" },
	resources: { orders: { type: "data.v1", port: "kv" } },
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
const evidence = [
	parseRecoveryEvidence({ resourceId: "orders", statement: "backup:dump-1" }),
];
const free = { disposition: "none", evidenceRef: "no-charge" } as const;
const gone: ObservedOutcome = {
	outcome: { kind: "destroyed", finalStateHash: "absent" },
	financial: free,
	evidenceRef: "inspect-1",
};
const untouched: ObservedOutcome = {
	outcome: { kind: "no-effect" },
	financial: free,
	evidenceRef: "inspect-2",
};

async function heldTeardown(overrides: Pick<YardRuntime, "tenantQuota"> = {}) {
	const volumes = new Set<string>();
	const provider = { inUse: true };
	const destroy = vi.fn(async () => {
		if (provider.inUse) throw new Error("volume is in use");
		volumes.delete("orders");
	});
	const dir = mkdtempSync(join(tmpdir(), "hobo-outcome-"));
	const store = createRuntimeLocalEventStore({ dataDir: dir });
	onTestFinished(() => {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const runtime: YardRuntime = {
		store,
		registry,
		actorHost: createInMemoryActorHost(),
		broker: createInProcessCredentialBroker(),
		executor: createInProcessExecutor({
			iac: {
				id: "self",
				preview: async () => ({ summary: "", changes: 1 }),
				apply: async () => {
					volumes.add("orders");
					return {};
				},
				refresh: async () => ({ drift: false, observed: {} }),
				destroy,
			},
		}),
		deployment: { kind: "cloud" },
		...overrides,
	};
	const down = (outcomeRecovery?: OutcomeRecovery) =>
		createYardClient(
			outcomeRecovery === undefined ? runtime : { ...runtime, outcomeRecovery },
		).down(bindle, {
			deploymentId: "shop",
			session,
			recoveryEvidence: evidence,
		});
	const up = await createYardClient(runtime).up(bindle, {
		deploymentId: "shop",
		session,
	});
	expect(up.status).toBe("deployed");
	expect((await down()).status).toBe("needs-human");
	return { down, destroy, provider, volumes };
}

type Held = Awaited<ReturnType<typeof heldTeardown>>;
function recovery(
	{ volumes }: Held,
	observed: ObservedOutcome | undefined,
	overrides: Partial<OutcomeRecovery> = {},
): OutcomeRecovery {
	return {
		observe: async () => observed,
		authorize: ({ actor }) => actor.id === session.principal.id,
		verifyOutcome: ({ claim }) =>
			(claim.outcome.kind === "destroyed") === !volumes.has("orders"),
		verifyFinancial: ({ claim }) => claim.financial.disposition === "none",
		...overrides,
	};
}
const unverified = (result: Awaited<ReturnType<Held["down"]>>) =>
	result.progress.filter(({ type }) => type === "resource.OutcomeUnverified");

it("keeps the hold and says a rerun cannot clear it when the Yard has no outcome check", async () => {
	const held = await heldTeardown();
	held.provider.inUse = false;
	const result = await held.down();
	expect(result).toMatchObject({
		status: "needs-human",
		unverifiedResources: ["orders"],
	});
	expect(unverified(result)).toEqual([
		expect.objectContaining({
			resourceId: "orders",
			detail: expect.stringContaining("will not clear it"),
		}),
	]);
	expect(held.destroy).toHaveBeenCalledOnce();
});

it("destroys again after the host verifies the first attempt changed nothing", async () => {
	const held = await heldTeardown();
	held.provider.inUse = false;
	const result = await held.down(recovery(held, untouched));
	expect(result).toMatchObject({ status: "destroyed", destroyed: ["orders"] });
	expect(unverified(result)).toEqual([]);
	expect(held.volumes.size).toBe(0);
	expect(held.destroy).toHaveBeenCalledTimes(2);
});

it("finishes without a second destroy when the host verifies the resource is gone", async () => {
	const held = await heldTeardown();
	held.volumes.clear();
	const result = await held.down(recovery(held, gone));
	expect(result).toMatchObject({ status: "destroyed", destroyed: [] });
	expect(held.destroy).toHaveBeenCalledOnce();
});

it.each([
	["gone", gone],
	["unchanged", untouched],
])(
	"returns the tenant's quota unit only once the outcome is verified as %s",
	async (_, observed) => {
		const claimed = new Set<string>();
		const held = await heldTeardown({
			tenantQuota: {
				claim: async ({ claimKey }) => {
					claimed.add(claimKey);
					return {};
				},
				release: async ({ claimKey }) => ({
					kind: claimed.delete(claimKey) ? "released" : "existing",
				}),
			},
		});
		expect(claimed.size).toBe(1);
		held.provider.inUse = false;
		expect((await held.down()).status).toBe("needs-human");
		expect(claimed.size).toBe(1);
		if (observed === gone) held.volumes.clear();
		const result = await held.down(recovery(held, observed));
		expect(result.status).toBe("destroyed");
		expect(claimed.size).toBe(0);
	},
);

it.each<[string, ObservedOutcome | undefined, Partial<OutcomeRecovery>]>([
	["a false claim that the resource is gone", gone, {}],
	["an unknown outcome", undefined, {}],
	["an unauthorized operator", untouched, { authorize: () => false }],
	["an unsettled charge", untouched, { verifyFinancial: () => false }],
	[
		"an unreachable provider",
		untouched,
		{
			observe: async () => {
				throw new Error("token=s3cret refused");
			},
		},
	],
])("keeps the hold on %s", async (_, observed, overrides) => {
	const held = await heldTeardown();
	held.provider.inUse = false;
	const result = await held.down(recovery(held, observed, overrides));
	expect(result.status).toBe("needs-human");
	expect(unverified(result)).toHaveLength(1);
	expect(JSON.stringify(result)).not.toContain("s3cret");
	expect(held.volumes.has("orders")).toBe(true);
	expect(held.destroy).toHaveBeenCalledOnce();
});
