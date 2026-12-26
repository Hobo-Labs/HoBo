import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import {
	createRegistryFromProviders,
	type RegistrableProvider,
} from "@hobo/control-plane";
import {
	openCatalogAuthority,
	openCatalogs,
} from "@hobo/control-plane/catalogs";
import { openOrganizations } from "@hobo/control-plane/organizations";
import { expect, it } from "vitest";
import {
	createPlanningResolver,
	PLANNING_REASON,
} from "../../src/adapters/planning.js";
import { digestOf } from "../../src/promotion/journal.js";
import {
	decodeResolvedSetBlob,
	encodeResolvedSetBlob,
} from "../../src/sets/resolved-set.js";
import { FakeBuild, FakeDesired } from "./doubles.js";
import { camp, context, MemoryEventStore, T0, TENANT } from "./store.js";

const provider = (id: string): RegistrableProvider => ({
	id,
	regions: ["us"],
	capabilities: [
		{
			port: "kv",
			satisfies: () => ({ kind: "full" }),
			estimateCost: () => ({ sku: id, unit: "hour", marginalPrice: "0" }),
		},
	],
	capabilityManifest: () => ({
		providerId: id,
		published: {},
		capabilities: { capabilities: [{ port: "kv", features: [] }] },
		cost: { facts: [] },
	}),
});

const RACKS = `schema: hobo.provider-manifest/v1
provider: { id: racks, displayName: Our racks, homepage: "https://racks.example.com", description: Runs in our own racks. }
capabilities:
  regions: [eu]
  mappings:
    - { id: kv/racks, port: kv, resourceClass: kv, providerService: racks.kv, features: [eventual] }
`;

it("plans a promotion within the catalog of the project's organization", async () => {
	const { parseManifest } = await import(
		createRequire(
			fileURLToPath(import.meta.resolve("@hobo/control-plane")),
		).resolve("@hobo/bindles")
	);
	const declaration = parseManifest({
		schema: "hobo.manifest/v1",
		componentHost: { kind: "wasmtime", version: "1.0.0" },
		resources: { sessions: { type: "data.v1", port: "kv" } },
	});
	const store = new MemoryEventStore();
	const desired = new FakeDesired();
	const registry = createRegistryFromProviders([provider("alpha")]);
	const member = { tenant: TENANT, principal: "idp.example/ada" };
	const organizations = openOrganizations({
		store,
		member,
		newId: () => "acme-1",
		mayAssignProject: async () => true,
	});
	const { id } = await organizations.create("Acme");
	await organizations.createWorkspace(id, "Web");
	const [workspace] = (await organizations.get(id)).workspaces;
	await organizations.assignProject(id, workspace?.id ?? "", "shop");
	const catalogs = openCatalogs({ store, member, registry });
	const resolver = createPlanningResolver({
		store,
		tenant: TENANT,
		now: () => T0,
		desired,
		registry,
		catalogs: openCatalogAuthority({ store }),
		declaration: async () => declaration,
		camp: async () => ({ environment: "prod", config: {} }),
	});
	const build = new FakeBuild().add("f1", {
		declarationHash: digestOf(declaration),
		bindle: "shop",
	});
	const promote = (campId = "us-1") =>
		resolver.resolve(
			{ build, campId: camp(campId), intent: "up" },
			context(() => T0),
		);
	const refused = (reason: string) => ({
		ok: false,
		reasons: [
			{
				code: PLANNING_REASON.planRejected,
				message: expect.stringContaining(reason),
				remediation: expect.stringContaining(reason),
			},
		],
	});

	await catalogs.decideShared(id, "alpha", "deprecated", "Moving away");
	expect(await promote()).toMatchObject(refused("Moving away"));
	await catalogs.decideShared(id, "alpha", "approved", "");
	const first = await promote();
	if (!first.ok) throw new Error("expected a plan");
	desired.seed("us-1", "f1", first.value.resolved);
	await catalogs.decideShared(id, "alpha", "deprecated", "Moving away");
	expect(await promote()).toMatchObject({ ok: true });
	await catalogs.decideShared(id, "alpha", "blocked", "No contract");
	expect(await promote()).toMatchObject(refused("No contract"));

	const empty = { ...first.value.resolved, matches: [] };
	const rollback = (before = empty) =>
		resolver.refusals?.(
			{
				build,
				campId: camp("us-1"),
				before,
				after: first.value.resolved,
			},
			context(() => T0),
		);
	expect(await rollback()).toMatchObject([
		{ message: expect.stringContaining("No contract") },
	]);
	expect(await rollback(first.value.resolved)).toEqual([]);

	await catalogs.propose(id, RACKS);
	const { entries } = await catalogs.get(id);
	const digest = entries.find((entry) => entry.id === "racks")?.digest ?? "";
	await catalogs.decidePrivate(id, "racks", digest, "approved", "");
	const own = await promote("eu-1");
	if (!own.ok) throw new Error("expected a plan");
	const { resolved } = own.value;
	expect(resolved.matches).toMatchObject([
		{ providerId: "racks", catalogOrganization: id },
	]);
	const blob = encodeResolvedSetBlob(resolved);
	expect(decodeResolvedSetBlob(blob.bytes, blob).matches).toEqual(
		resolved.matches,
	);
	desired.seed("eu-1", "f1", resolved);
	expect(await promote("eu-1")).toMatchObject({ ok: true });
});
