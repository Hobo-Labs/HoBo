import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseManifest } from "@hobo/bindles";
import {
	createInProcessCredentialBroker,
	createInProcessExecutor,
	type PlannerRegistry,
	parseRecoveryEvidence,
	publishRelease,
} from "@hobo/control-plane";
import {
	CatalogError,
	openCatalogAuthority,
	openCatalogs,
} from "@hobo/control-plane/catalogs";
import { openOrganizations } from "@hobo/control-plane/organizations";
import { createInMemoryActorHost } from "@hobo/data-cqrs";
import { createRuntimeLocalEventStore } from "@hobo/runtime-local";
import { expect, it, onTestFinished } from "vitest";
import {
	createYardClient,
	planHostingAuthoritatively,
	type YardSession,
} from "../src/index.js";
import {
	createFakeDelivery,
	fakeBuildManifestCodec,
} from "./cd-delivery-fakes.js";
import { hostingFixture, manifest } from "./support/hosting-fixture.js";
import { release, sample } from "./support/release-fixture.js";

const session: YardSession = {
	tenant: "acme",
	principal: { kind: "user", id: "idp.example/ada" },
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
	providers: () => ["first", "second"],
	definitions: () =>
		["first", "second"].map((providerId, index) => ({
			port: "kv",
			id: `${providerId}:kv`,
			providerId,
			features: [],
			regions: ["eu"],
			specificity: 1,
			priority: 2 - index,
			cost: {
				sku: "local",
				marginalPrice: "0",
				unit: "hour",
				pricingStatus: "verified-zero",
			},
			satisfies: () => ({ kind: "full" }),
		})),
};

function eventStore() {
	const dataDir = mkdtempSync(join(tmpdir(), "hobo-yard-catalog-"));
	const store = createRuntimeLocalEventStore({ dataDir });
	onTestFinished(() => {
		store.close();
		rmSync(dataDir, { recursive: true, force: true });
	});
	return store;
}

async function catalog(
	store: Parameters<typeof openCatalogs>[0]["store"],
	shared: PlannerRegistry,
	{ tenant, principal }: YardSession,
) {
	const member = { tenant, principal: principal.id };
	const { id } = await openOrganizations({
		store,
		member,
		newId: () => "acme-1",
		mayAssignProject: async () => true,
	}).create("Acme");
	const catalogs = openCatalogs({ store, member, registry: shared });
	return (provider: string, state: string, reason = "") =>
		catalogs.decideShared(id, provider, state, reason);
}

function yard(kind: "cloud" | "cd", uncertain: () => boolean = () => false) {
	const store = eventStore();
	const destroyed: string[] = [];
	const authority = openCatalogAuthority({ store });
	const base = {
		store,
		actorHost: createInMemoryActorHost(),
		registry,
		catalogs: {
			...authority,
			teardown: async (...input: Parameters<typeof authority.teardown>) => {
				if (uncertain())
					throw new CatalogError("entry-changed", "The region is uncertain.");
				return authority.teardown(...input);
			},
		},
		broker: createInProcessCredentialBroker(),
		executor: createInProcessExecutor({
			iac: {
				id: "local",
				preview: async () => ({ summary: "one change", changes: 1 }),
				apply: async () => ({}),
				destroy: async ({ resourceId }) => {
					destroyed.push(resourceId);
				},
				refresh: async () => ({ drift: false, observed: {} }),
			},
		}),
	};
	const client = createYardClient({
		...base,
		deployment:
			kind === "cloud"
				? { kind }
				: {
						kind,
						cd: createFakeDelivery({
							store,
							registry,
							orchestrator: base,
							tenant: "acme",
						}).cd,
						buildManifest: fakeBuildManifestCodec,
					},
	});
	return { store, client, destroyed };
}

it.each(["cloud", "cd"] as const)(
	"previews a %s deployment on the provider it already uses",
	async (kind) => {
		const { store, client } = yard(kind);
		const decide = await catalog(store, registry, session);
		const options = { deploymentId: "shop", session };
		await client.up(bindle, options);
		await decide("first", "deprecated", "Moving away");
		expect(await client.preview(bindle, options)).toMatchObject({
			resources: [{ provider: "first" }],
		});
		await decide("first", "blocked", "No contract");
		expect(await client.preview(bindle, options)).toMatchObject({ ok: false });
		expect(
			await client.preview(bindle, {
				...options,
				session: {
					...session,
					principal: { kind: "user", id: "idp.example/zed" },
				},
			}),
		).toEqual(client.plan(bindle, options));
	},
);

it.each(["down", "recorded"] as const)(
	"deploys within the catalog and removes from the provider in use via %s",
	async (method) => {
		const { store, client, destroyed } = yard("cloud");
		const decide = await catalog(store, registry, session);
		const options = { deploymentId: "shop", session };
		await decide("first", "blocked", "No contract");
		await decide("second", "blocked", "Too slow");
		const refusal = {
			remediations: [
				{
					code: "catalog.entry-not-allowed",
					remediation: expect.stringContaining(
						"Acme does not allow first: No contract. Acme does not allow second: Too slow.",
					),
				},
			],
		};
		expect(await client.preview(bindle, options)).toMatchObject(refusal);
		expect(await client.up(bindle, options)).toMatchObject(refusal);
		await decide("second", "approved");
		expect(await client.preview(bindle, options)).toMatchObject({
			resources: [{ provider: "second" }],
		});
		expect(await client.up(bindle, options)).toMatchObject({
			status: "deployed",
			plan: { resources: [{ provider: "second" }] },
		});
		await decide("first", "approved");
		await decide("second", "blocked");
		const request = {
			...options,
			recoveryEvidence: [
				parseRecoveryEvidence({
					resourceId: "sessions",
					statement: "waiver:test data",
				}),
			],
		};
		const result =
			method === "down"
				? await client.down(bindle, request)
				: (await client.teardownRecorded(request)).result;
		expect(result).toMatchObject({ status: "destroyed" });
		expect(destroyed).toEqual(["sessions"]);
	},
);

it.each(["cloud", "cd"] as const)(
	"gives the organization's reason with the release refusal on the %s lane",
	async (kind) => {
		const { store, client } = yard(kind);
		const decide = await catalog(store, registry, session);
		await publishRelease(store, release(1, "first"), session.principal);
		await decide("first", "blocked", "No contract");
		await decide("second", "blocked", "Too slow");
		expect(
			await client.up(sample, { deploymentId: "shop", session }),
		).toMatchObject({
			status: "rejected",
			remediations: [
				{
					code: "catalog.entry-not-allowed",
					remediation: expect.stringContaining("No contract"),
				},
				{ code: "release.provider-mismatch" },
			],
		});
	},
);

it.each(["down", "recorded"] as const)(
	"removes nothing, and says why, when the provider in use is uncertain via %s",
	async (method) => {
		let uncertain = false;
		const { client, destroyed } = yard("cloud", () => uncertain);
		const options = { deploymentId: "shop", session };
		await client.up(bindle, options);
		uncertain = true;
		const request = {
			...options,
			recoveryEvidence: [
				parseRecoveryEvidence({
					resourceId: "sessions",
					statement: "waiver:test data",
				}),
			],
		};
		const result =
			method === "down"
				? await client.down(bindle, request)
				: (await client.teardownRecorded(request)).result;
		expect(result).toMatchObject({
			status: "needs-human",
			destroyed: [],
			unverifiedResources: ["sessions"],
			progress: [{ detail: "The region is uncertain." }],
		});
		expect(destroyed).toEqual([]);
	},
);

const hosted: YardSession = { ...session, tenant: "tenant" };

it("checks the catalog when it plans with a hosting budget", async () => {
	const fixture = hostingFixture();
	onTestFinished(() => fixture.close());
	const { store, registry: shared } = fixture.runtime;
	const decide = await catalog(store, shared, hosted);
	const runtime = {
		...fixture.runtime,
		catalogs: openCatalogAuthority({ store }),
	};
	const options = {
		deploymentId: "shop",
		session: hosted,
		config: { budgetId: "hosting" },
	};
	expect(
		await planHostingAuthoritatively(runtime, manifest, options),
	).toMatchObject({ ok: true });
	await decide("host", "blocked", "No contract");
	expect(
		await planHostingAuthoritatively(runtime, manifest, options),
	).toMatchObject({
		ok: false,
		remediations: [{ code: "catalog.entry-not-allowed" }],
	});
});
