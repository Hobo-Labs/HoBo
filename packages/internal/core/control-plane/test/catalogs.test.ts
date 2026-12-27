import { createHash } from "node:crypto";
import type { PrincipalRef } from "@hobo/core";
import { CueConstraintError } from "@hobo/core/cue";
import { isJsonObject } from "@hobo/core/json";
import { createInMemoryActorHost } from "@hobo/data-cqrs";
import type { ContributedApp } from "@hobo/manifest-contribution";
import { describe, expect, it } from "vitest";
import {
	catalogStream,
	type DecisionId,
	openCatalogAuthority,
	openCatalogs,
	parseCatalogEntry,
} from "../src/catalogs/index.js";
import {
	resourceFailed,
	resourceProvisioned,
	resourceProvisioning,
} from "../src/events.js";
import { deploy } from "../src/gateway/gateway.js";
import { lowerManifest } from "../src/index.js";
import { desiredSpecHash } from "../src/orchestrator/desired-state.js";
import { openOrganizations } from "../src/organizations/index.js";
import type { DeploymentPlan } from "../src/plan-types.js";
import { matchResource } from "../src/planner/matching.js";
import { plan as planBindle } from "../src/planner/plan.js";
import type { PlannerRegistry } from "../src/registry/catalog.js";
import { collectStream } from "../src/store/index.js";
import { bindle, registry as single } from "./support/memory-gateway.js";
import { memoryJournal } from "./support/memory-tenancy.js";

const ADA = "idp.example/ada";
const BO = "idp.example/bo";
const CY = "idp.example/cy";

const user = (id: string): PrincipalRef => ({ kind: "user", id });

const manifest = (id: string, description = "Runs in our own racks.") =>
	`schema: hobo.provider-manifest/v1
provider: { id: ${id}, displayName: Our racks, homepage: "https://racks.example.com", description: ${description} }
capabilities:
  regions: [eu]
  mappings:
    - { id: kv/racks, port: kv, resourceClass: kv, providerService: racks.kv, features: [eventual] }
`;

const listing = (changes: Partial<ContributedApp> = {}) =>
	JSON.stringify({
		schemaVersion: "hobo.contributed-app/v1",
		id: "rota",
		title: "Staff rota",
		version: "1.0.0",
		outcome: "See who works today.",
		contributor: { name: "Acme", url: "https://acme.example" },
		support: "https://acme.example/help",
		folder: "app",
		source: {
			repository: "https://git.acme.example/rota.git",
			revision: "a".repeat(40),
		},
		requirements: ["Git"],
		settings: [],
		credentials: [],
		generatedSecrets: [],
		data: [{ what: "Shifts", goes: "Stay on this computer." }],
		targets: [
			{
				id: "computer",
				name: "This computer",
				offer: "A page only you can open",
				evidence: { mode: "local", availability: "available" },
			},
		],
		health: [{ target: "computer", path: "/", status: 200 }],
		firstUse: ["Open the page."],
		outputs: [{ name: "Page address", use: "Open it in a browser." }],
		teardown: { removes: ["The page."], keeps: [] },
		notices: [
			{
				subject: "Staff rota",
				license: "MIT",
				url: "https://acme.example/mit",
			},
		],
		...changes,
	});

const registry: PlannerRegistry = {
	...single,
	providers: () => ["self", "@hobo/other"],
	definitions: () =>
		["self", "@hobo/other"].flatMap((providerId, index) =>
			single.definitions().map((definition) => ({
				...definition,
				id: `${providerId}:kv`,
				providerId,
				priority: 2 - index,
			})),
		),
};

async function company(
	shared: PlannerRegistry = registry,
	{ journal: store } = memoryJournal(),
	decisionId?: DecisionId,
) {
	let issued = 0;
	const organizations = (principal: string, tenant = "acme") =>
		openOrganizations({
			store,
			member: { tenant, principal },
			newId: () => `id-${++issued}`,
			mayAssignProject: async () => true,
		});
	const catalogs = (principal: string, tenant = "acme") =>
		openCatalogs({
			store,
			member: { tenant, principal },
			registry: shared,
			decisionId,
		});
	const found = async (name: string, project: string, principal = ADA) => {
		const own = organizations(principal);
		const { id } = await own.create(name);
		const { workspaces } = await own.createWorkspace(id, "Main");
		await own.assignProject(id, workspaces[0]?.id ?? "", project);
		return id;
	};
	const id = await found("Acme", "shop");
	await organizations(ADA).setMember(id, BO, "operator");
	await organizations(ADA).setMember(id, CY, "viewer");
	const authority = openCatalogAuthority({ store, decisionId });
	const plan = (
		deploymentId = "shop",
		names = ["sessions"],
		actor: PrincipalRef = user(ADA),
	) =>
		deploy(
			{
				store,
				actorHost: createInMemoryActorHost(),
				registry: shared,
				catalogs: authority,
			},
			{ deploymentId, bindle: bindle("kv", names) },
			{
				tenant: "acme",
				actor,
			},
		);
	const provision = async (deploymentId = "shop") => {
		const planned = await plan(deploymentId);
		if (planned.status !== "planned") throw new Error("expected a plan");
		await store.append(
			planned.streamId,
			planned.plan.resources.map((resource) =>
				resourceProvisioned({
					deploymentId,
					resourceId: resource.name,
					outputs: {},
					execId: "first",
					specHash: desiredSpecHash(resource),
				}),
			),
			{
				expectedSeq: planned.seq,
				tenant: "acme",
				actor: user(ADA),
			},
		);
		return planned;
	};
	const teardown = async (deploymentId = "shop") => {
		const removal = await authority.teardown(shared, {
			tenant: "acme",
			actor: user(ADA),
			deploymentId,
		});
		const outcome = planBindle(bindle("kv"), { deploymentId }, removal);
		return outcome.ok
			? outcome.plan.resources.map(
					({ provider, region }) => `${provider}@${region}`,
				)
			: outcome.remediations;
	};
	const approve = async (organization: string, content: string) => {
		const entryId = await catalogs(ADA).propose(organization, content);
		const { entries } = await catalogs(ADA).get(organization);
		const { digest = "" } = entries.find(({ id }) => id === entryId) ?? {};
		await catalogs(ADA).decidePrivate(
			organization,
			entryId,
			digest,
			"approved",
			"",
		);
	};
	return {
		provision,
		teardown,
		approve,
		store,
		organizations,
		catalogs,
		found,
		authority,
		plan,
		id,
	};
}

const specHashFor = ({ resources: [resource] }: DeploymentPlan) =>
	resource ? desiredSpecHash(resource) : "";

const provider = (outcome: Awaited<ReturnType<typeof deploy>>) =>
	outcome.status === "planned"
		? outcome.plan.resources.map((resource) => resource.provider)
		: outcome.remediations.map(({ code, remediation }) => [code, remediation]);

const refused = (...reasons: string[]) =>
	reasons.map((reason) => [
		"catalog.entry-not-allowed",
		expect.stringContaining(reason),
	]);

const none: PlannerRegistry = {
	...registry,
	providers: () => [],
	definitions: () => [],
};

const onlySelf: PlannerRegistry = {
	...registry,
	providers: () => ["self"],
	definitions: () =>
		registry.definitions().filter(({ providerId }) => providerId === "self"),
};

describe("organization catalogs", () => {
	it("plans on an allowed provider and refuses, with the reason, when none is left", async () => {
		const { catalogs, plan, id } = await company();
		expect(provider(await plan())).toEqual(["self"]);
		await catalogs(ADA).decideShared(id, "self", "blocked", "No contract");
		expect(provider(await plan())).toEqual(["@hobo/other"]);
		await catalogs(ADA).setUnlisted(id, "blocked");
		expect(provider(await plan())).toEqual(
			refused(
				"Acme does not allow self: No contract. Acme has not approved @hobo/other",
			),
		);
		await catalogs(ADA).decideShared(id, "@hobo/other", "approved", "");
		expect(provider(await plan())).toEqual(["@hobo/other"]);
	});

	it("keeps a deprecated provider only for what already runs on it", async () => {
		const { provision, catalogs, plan, id } = await company(onlySelf);
		await provision();
		await catalogs(ADA).decideShared(id, "self", "deprecated", "Moving away");
		expect(provider(await plan())).toEqual(["self"]);
		expect(provider(await plan("shop", ["sessions", "carts"]))).toEqual(
			refused("only where it is already in use: Moving away."),
		);
	});

	it("keeps a running resource on its provider when the provider is refused", async () => {
		const { store, provision, teardown, catalogs, plan, id } = await company();
		const first = await provision();
		await catalogs(ADA).decideShared(id, "self", "blocked", "No contract");
		expect(provider(await plan())).toEqual(
			refused("Acme does not allow self: No contract."),
		);
		const events = await collectStream(store, first.streamId);
		expect(events).toHaveLength(first.seq + 1);
		expect(provider(await plan("shop", ["sessions", "carts"]))).toEqual(
			refused("Acme does not allow self: No contract."),
		);
		expect(await teardown()).toEqual(["self@eu"]);
	});

	it("removes a deployment from the provider that the catalog chose", async () => {
		const { provision, teardown, catalogs, id } = await company();
		await catalogs(ADA).decideShared(id, "self", "blocked", "");
		expect(provider(await provision())).toEqual(["@hobo/other"]);
		await catalogs(ADA).decideShared(id, "self", "approved", "");
		expect(await teardown()).toEqual(["@hobo/other@eu"]);
	});

	it("stops planning on a private provider once the project left, but still removes it", async () => {
		const { organizations, approve, provision, teardown, plan, id } =
			await company(none);
		await approve(id, manifest("racks"));
		expect(provider(await provision())).toEqual(["racks"]);
		const [workspace] = (await organizations(ADA).get(id)).workspaces;
		await organizations(ADA).unassignProject(id, workspace?.id ?? "", "shop");
		expect(provider(await plan())).toEqual(
			refused("racks is not available to this project."),
		);
		expect(await teardown()).toEqual(["racks@eu"]);
	});

	it("keeps a running resource where it is when a better provider is approved again", async () => {
		const { provision, catalogs, plan, id } = await company();
		await catalogs(ADA).decideShared(id, "self", "blocked", "");
		await provision();
		await catalogs(ADA).decideShared(id, "self", "approved", "");
		expect(provider(await plan("shop", ["sessions", "carts"]))).toEqual([
			"self",
			"@hobo/other",
		]);
	});

	it("keeps teardown in the provisioned region while a replacement is pending", async () => {
		const { approve, catalogs, provision, teardown, id } = await company(none);
		await approve(id, manifest("racks"));
		const first = await provision();
		expect(first.plan.resources).toMatchObject([
			{ name: "sessions", provider: "racks", region: "eu" },
		]);
		await catalogs(ADA).propose(id, manifest("racks").replace("[eu]", "[us]"));
		expect((await catalogs(ADA).get(id)).entries).toMatchObject([
			{ id: "racks", state: "proposed" },
		]);
		expect(await teardown()).toEqual(["racks@eu"]);
	});

	it("removes each deployment in its own region after a private entry is replaced", async () => {
		const { approve, organizations, provision, teardown, id } =
			await company(none);
		await approve(id, manifest("racks"));
		await provision();
		await approve(id, manifest("racks").replace("[eu]", "[us]"));
		const owner = organizations(ADA);
		const [workspace] = (await owner.get(id)).workspaces;
		await owner.assignProject(id, workspace?.id ?? "", "store");
		const second = await provision("store");
		expect(second.plan.resources).toMatchObject([
			{ name: "sessions", provider: "racks", region: "us" },
		]);
		expect(await teardown()).toEqual(["racks@eu"]);
		expect(await teardown("store")).toEqual(["racks@us"]);
	});

	it("keeps the supplier selected before provisioning when a later decision arrives", async () => {
		const { approve, plan, teardown, id, store } = await company(none);
		await approve(id, manifest("racks"));
		const first = await plan();
		if (first.status !== "planned") throw new Error("expected a plan");
		const [resource] = first.plan.resources;
		if (!resource) throw new Error("expected a resource");
		const decision = (await collectStream(store, first.streamId)).find(
			(event) => event.type === "match.Decided",
		);
		if (!decision || !isJsonObject(decision.data))
			throw new Error("expected a match");
		const operation = {
			deploymentId: "shop",
			resourceId: resource.name,
			execId: "first",
			specHash: desiredSpecHash(resource),
		};
		await store.append(
			first.streamId,
			[
				resourceProvisioning({
					...operation,
					providerId: resource.provider,
					programHash: "program",
				}),
				{
					type: decision.type,
					data: { ...decision.data, catalogOrganization: "other" },
				},
				resourceProvisioned({ ...operation, outputs: {} }),
				{
					type: decision.type,
					data: { ...decision.data, catalogOrganization: "newest" },
				},
			],
			{ expectedSeq: first.seq, tenant: "acme", actor: user(ADA) },
		);
		expect(await teardown()).toEqual(["racks@eu"]);
	});

	it("removes a deployment after its private entry was approved again with other details", async () => {
		const { approve, provision, teardown, id } = await company(none);
		await approve(id, manifest("racks"));
		await provision();
		await approve(id, manifest("racks", "A different installation."));
		expect(await teardown()).toEqual(["racks@eu"]);
	});

	it.each([
		{ provisioned: false, changed: false, removal: ["racks@eu"] },
		{ provisioned: true, changed: false, removal: ["racks@eu"] },
		{ provisioned: true, changed: true, removal: undefined },
	])(
		"removes a failed resource only from a certain region: %o",
		async ({ provisioned, changed, removal }) => {
			const { approve, provision, plan, teardown, id, store } =
				await company(none);
			await approve(id, manifest("racks"));
			if (provisioned) await provision();
			if (changed) await approve(id, manifest("racks").replace("[eu]", "[us]"));
			const next = await plan(
				"shop",
				changed ? ["sessions", "carts"] : undefined,
			);
			if (next.status !== "planned") throw new Error("expected a plan");

			const operation = {
				deploymentId: "shop",
				resourceId: "sessions",
				execId: "second",
			};
			await store.append(
				next.streamId,
				[
					resourceProvisioning({
						...operation,
						providerId: "racks",
						programHash: "program",
						specHash: provisioned ? "changed" : specHashFor(next.plan),
					}),
					resourceFailed({ ...operation, reason: "refused", retryable: false }),
				],
				{
					expectedSeq: (await collectStream(store, next.streamId)).length,
					tenant: "acme",
					actor: user(ADA),
				},
			);
			if (removal) expect(await teardown()).toEqual(removal);
			else
				await expect(teardown()).rejects.toMatchObject({
					code: "entry-changed",
				});
		},
	);

	it("does not mix up two organizations' private entries with one ID", async () => {
		const { organizations, found, approve, provision, teardown, plan, id } =
			await company(none);
		const other = await found("Globex", "store");
		await approve(other, manifest("racks").replace("[eu]", "[us]"));
		await approve(id, manifest("racks"));
		await provision();
		const [from] = (await organizations(ADA).get(id)).workspaces;
		const [to] = (await organizations(ADA).get(other)).workspaces;
		await organizations(ADA).unassignProject(id, from?.id ?? "", "shop");
		await organizations(ADA).assignProject(other, to?.id ?? "", "shop");
		expect(provider(await plan())).toEqual(
			refused("racks is not available to this project."),
		);
		expect(await teardown()).toEqual(["racks@eu"]);
	});

	it("refuses an installed provider that took the ID of a private entry until an owner decides", async () => {
		const journal = memoryJournal();
		const before = await company(none, journal);
		await before.catalogs(ADA).propose(before.id, manifest("self"));
		const authority = openCatalogAuthority({ store: before.store });
		const ruling = async () =>
			(
				await authority.planning(onlySelf, {
					tenant: "acme",
					actor: user(ADA),
					deploymentId: "shop",
				})
			).refusal?.("self", "sessions");
		expect(await ruling()).toBe(
			"Acme does not allow self: the organization has its own entry with this ID.",
		);
		await openCatalogs({
			store: before.store,
			member: { tenant: "acme", principal: ADA },
			registry: onlySelf,
		}).decideShared(before.id, "self", "approved", "");
		expect(await ruling()).toBeUndefined();
	});

	it("keeps a running private provider when a shared one takes its ID", async () => {
		const { authority, approve, provision, id } = await company(none);
		await approve(id, manifest("self"));
		await provision();
		const scope = { tenant: "acme", actor: user(ADA), deploymentId: "shop" };
		for (const governed of [
			await authority.planning(onlySelf, scope),
			await authority.teardown(onlySelf, scope),
		]) {
			expect(governed.definitions()).toMatchObject([
				{ providerId: "self", organization: id, regions: ["eu"] },
			]);
			expect(governed.refusal?.("self", "sessions")).toBeUndefined();
		}
	});

	it("leaves a person without an organization ungoverned", async () => {
		const { authority } = await company();
		const scope = {
			tenant: "acme",
			actor: user("idp.example/zed"),
			deploymentId: "other",
		};
		expect(await authority.planning(registry, scope)).toBe(registry);
	});

	it("tells another account nothing about a deployment it may not see", async () => {
		const { authority, provision } = await company();
		await provision();
		const scope = {
			tenant: "acme",
			actor: user("idp.example/zed"),
			deploymentId: "shop",
		};
		expect(await authority.planning(registry, scope)).toBe(registry);
	});

	it("reads line endings alike and survives a manifest it can no longer read", async () => {
		const { approve, catalogs, store, plan, id } = await company();
		await approve(id, manifest("racks"));
		await catalogs(ADA).propose(id, manifest("racks").replaceAll("\n", "\r\n"));
		expect((await catalogs(ADA).get(id)).entries).toContainEqual(
			expect.objectContaining({ id: "racks", state: "approved" }),
		);
		const content = "schema: hobo.provider-manifest/v0";
		const events = await collectStream(store, catalogStream("acme"));
		await store.append(
			catalogStream("acme"),
			[
				{
					type: "catalog.PrivateEntryProposed",
					data: {
						organization: id,
						entry: {
							kind: "provider",
							id: "old",
							title: "Old",
							summary: "",
							content,
							digest: `sha256:${createHash("sha256").update(content).digest("hex")}`,
						},
					},
				},
			],
			{ expectedSeq: events.length, tenant: "acme", actor: user(ADA) },
		);
		expect((await catalogs(ADA).get(id)).entries).toContainEqual(
			expect.objectContaining({ id: "old", provides: [] }),
		);
		expect((await plan()).status).toBe("planned");
	});

	it("applies the catalog to an agent and to a prefixed account of a member", async () => {
		const { catalogs, plan, id } = await company(onlySelf);
		await catalogs(ADA).decideShared(id, "self", "blocked", "");
		for (const [project, actor] of [
			["by-agent", { kind: "agent", id: "ci", delegatedBy: user(ADA) }],
			["by-account", { kind: "user", id: `user:${ADA}` }],
		] as const)
			expect(provider(await plan(project, ["sessions"], actor))).toEqual(
				refused("Acme does not allow self."),
			);
	});

	it("does not let a private entry stand in for a provider that awaits approval", async () => {
		const { catalogs, id } = await company({
			...registry,
			held: () => [{ providerId: "racks", ports: ["kv"] }],
		});
		await expect(
			catalogs(BO).propose(id, manifest("racks")),
		).rejects.toMatchObject({ code: "id-taken" });
	});

	it("names the catalog when only placement rules out the allowed providers", async () => {
		const placed: PlannerRegistry = {
			...registry,
			definitions: () =>
				registry.definitions().map((definition) => ({
					...definition,
					regions: definition.providerId === "self" ? ["eu"] : ["us"],
				})),
			refusal: (id) =>
				id === "self" ? "Acme does not allow self." : undefined,
		};
		const intent = lowerManifest(bindle("kv"))[0];
		if (intent === undefined) throw new Error("expected an intent");
		for (const wanted of [
			{ ...intent, region: "eu" },
			{
				...intent,
				placement: {
					selectors: [],
					affinities: [],
					pickN: { count: 2 },
				},
			},
		])
			expect(matchResource(wanted, placed)).toMatchObject({
				ok: false,
				remediation: { code: "catalog.entry-not-allowed" },
			});
		expect(matchResource({ ...intent, region: "ap" }, placed)).toMatchObject({
			ok: false,
			remediation: { code: "placement.region-unavailable" },
		});
	});

	it("decides a rejected budgeted request again", async () => {
		const { store, catalogs, authority, id } = await company(onlySelf);
		const request = () =>
			deploy(
				{
					store,
					actorHost: createInMemoryActorHost(),
					registry: onlySelf,
					catalogs: authority,
				},
				{
					deploymentId: "shop",
					bindle: bindle("kv"),
					config: { budgetId: "main" },
				},
				{ tenant: "acme", actor: user(ADA) },
			);
		const first = await request();
		await catalogs(ADA).setUnlisted(id, "blocked");
		expect((await request()).seq).toBeGreaterThan(first.seq);
	});

	it("rejects a repeat of a budgeted deployment without touching its reservation", async () => {
		const { store, catalogs, plan, id } = await company();
		const first = await plan();
		await store.append(
			first.streamId,
			[{ type: "hosting.BudgetReserved", data: { deploymentId: "shop" } }],
			{
				expectedSeq: first.seq,
				tenant: "acme",
				actor: user(ADA),
			},
		);
		await catalogs(ADA).decideShared(id, "self", "blocked", "No contract");
		expect(provider(await plan())).toEqual(
			refused("Acme does not allow self: No contract."),
		);
		const events = await collectStream(store, first.streamId);
		expect(events).toHaveLength(first.seq + 1);
	});

	it("plans a private entry only for its own organization, once an owner approved it", async () => {
		const { catalogs, found, plan, id } = await company(none);
		const other = await found("Globex", "store");
		await catalogs(BO).propose(id, manifest("racks"));
		expect(provider(await plan())).toEqual(
			refused("Acme has not approved Our racks yet."),
		);
		const [entry] = (await catalogs(ADA).get(id)).entries;
		expect(entry).toMatchObject({
			source: "private",
			id: "racks",
			state: "proposed",
			provides: ["kv"],
		});
		await catalogs(ADA).decidePrivate(
			id,
			"racks",
			entry?.digest ?? "",
			"approved",
			"",
		);
		expect(provider(await plan())).toEqual(["racks"]);
		for (const project of ["store", "unassigned"])
			expect(JSON.stringify(await plan(project))).not.toContain("racks");
		expect((await catalogs(ADA).get(other)).entries).toEqual([]);
		await catalogs(ADA).decidePrivate(
			id,
			"racks",
			entry?.digest ?? "",
			"retired",
			"Sold",
		);
		expect(provider(await plan())).toEqual(
			refused("Acme has retired Our racks: Sold."),
		);
	});

	it("answers for one provider what planning then does", async () => {
		const { catalogs, found, plan, id } = await company(onlySelf);
		const other = await found("Globex", "store");
		const agrees = async (organization: string, project: string) => {
			const answer = await catalogs(CY).rule(organization, "self");
			expect(provider(await plan(project))).toEqual(
				answer.ruling === "refused" ? refused(answer.reason) : ["self"],
			);
			return answer;
		};
		await catalogs(ADA).decideShared(other, "self", "blocked", "No contract");
		await expect(catalogs(ADA).rule(other, "self")).resolves.toEqual({
			ruling: "refused",
			reason: "Globex does not allow self: No contract.",
		});
		expect(provider(await plan("store"))).toEqual(
			refused("Globex does not allow self: No contract."),
		);
		await expect(agrees(id, "shop")).resolves.toEqual({
			ruling: "allowed",
			decided: false,
		});
		await catalogs(ADA).setUnlisted(id, "blocked");
		await expect(agrees(id, "shop")).resolves.toMatchObject({
			ruling: "refused",
		});
		await catalogs(ADA).decideShared(id, "self", "deprecated", "Leaving");
		await expect(agrees(id, "shop")).resolves.toEqual({
			ruling: "refused",
			reason: "Acme allows self only where it is already in use: Leaving.",
		});
		await catalogs(ADA).decideShared(id, "self", "approved", "");
		await expect(agrees(id, "shop")).resolves.toEqual({
			ruling: "allowed",
			decided: true,
		});
	});

	it("keeps one decision for a provider that is offered under two IDs", async () => {
		const native = (id: string) => id.replace("@hobo/", "");
		const { provision, catalogs, plan, id } = await company(
			{
				...registry,
				providers: () => ["other", "@hobo/other"],
				definitions: () =>
					registry
						.definitions()
						.map((definition) =>
							definition.providerId === "self"
								? { ...definition, id: "other:kv", providerId: "other" }
								: definition,
						),
			},
			undefined,
			native,
		);
		const listed = async () =>
			(await catalogs(CY).get(id)).entries.map((entry) => [
				entry.id,
				entry.state,
				entry.provides,
			]);
		await catalogs(ADA).setUnlisted(id, "blocked");
		expect(await listed()).toEqual([["other", "blocked", ["kv"]]]);
		await catalogs(ADA).decideShared(id, "other", "approved", "");
		expect(await listed()).toEqual([["other", "approved", ["kv"]]]);
		for (const name of ["other", "@hobo/other"])
			await expect(catalogs(CY).rule(id, name)).resolves.toEqual({
				ruling: "allowed",
				decided: true,
			});
		await provision();
		await catalogs(ADA).decideShared(id, "@hobo/other", "blocked", "No budget");
		expect(await listed()).toEqual([["other", "blocked", ["kv"]]]);
		for (const name of ["other", "@hobo/other"])
			await expect(catalogs(CY).rule(id, name)).resolves.toEqual({
				ruling: "refused",
				reason: `Acme does not allow ${name}: No budget.`,
			});
		expect(provider(await plan())).toEqual(
			refused("Acme does not allow other: No budget."),
		);
		expect(provider(await plan("unassigned"))).toEqual(
			refused(
				"Acme does not allow other: No budget. Acme does not allow @hobo/other: No budget.",
			),
		);
	});

	it("does not let a private entry take either ID of an installed provider", async () => {
		const { catalogs, id } = await company(
			{ ...registry, providers: () => ["@hobo/other"] },
			undefined,
			(provider) => provider.replace("@hobo/", ""),
		);
		await expect(
			catalogs(ADA).propose(id, manifest("other")),
		).rejects.toMatchObject({ code: "id-taken" });
	});

	it("answers for a private entry only in its own organization", async () => {
		const { approve, catalogs, found, plan, id } = await company(none);
		const other = await found("Globex", "store");
		await catalogs(BO).propose(id, manifest("racks"));
		const { ruling, reason } = {
			reason: "",
			...(await catalogs(CY).rule(id, "racks")),
		};
		expect(ruling).toBe("refused");
		expect(provider(await plan())).toEqual(refused(reason));
		await approve(id, manifest("racks"));
		await expect(catalogs(CY).rule(id, "racks")).resolves.toEqual({
			ruling: "allowed",
			decided: true,
		});
		expect(provider(await plan())).toEqual(["racks"]);
		for (const [organization, asked] of [
			[other, "racks"],
			[id, "Racks"],
			[id, "nowhere"],
		] as const)
			await expect(catalogs(ADA).rule(organization, asked)).resolves.toEqual({
				ruling: "unknown",
			});
	});

	it("applies every catalog of the person who plans an unassigned project", async () => {
		const { catalogs, found, plan, id } = await company();
		const other = await found("Globex", "store");
		await catalogs(ADA).decideShared(id, "self", "blocked", "");
		await catalogs(ADA).decideShared(other, "@hobo/other", "blocked", "");
		expect(provider(await plan("shop"))).toEqual(["@hobo/other"]);
		expect(provider(await plan("store"))).toEqual(["self"]);
		expect(provider(await plan("unassigned"))).toEqual(
			refused("Acme does not allow self. Globex does not allow @hobo/other."),
		);
		expect(provider(await plan("elsewhere", ["sessions"], user(CY)))).toEqual([
			"@hobo/other",
		]);
		expect(
			provider(await plan("stranger", ["sessions"], user("idp.example/di"))),
		).toEqual(["self"]);
	});

	it.each([
		["operator", BO, true],
		["viewer", CY, false],
	] as const)(
		"lets a %s decide nothing",
		async (_role, principal, proposes) => {
			const { catalogs, id } = await company();
			const member = catalogs(principal);
			const proposal = member.propose(id, manifest("racks"));
			if (proposes) await expect(proposal).resolves.toBe("racks");
			else {
				await expect(proposal).rejects.toMatchObject({ code: "forbidden" });
				await catalogs(ADA).propose(id, manifest("racks"));
			}
			const digest =
				(await member.get(id)).entries.find(({ id }) => id === "racks")
					?.digest ?? "";
			for (const attempt of [
				member.setUnlisted(id, "blocked"),
				member.decideShared(id, "self", "blocked", ""),
				member.decidePrivate(id, "racks", digest, "approved", ""),
			])
				await expect(attempt).rejects.toMatchObject({ code: "forbidden" });
			await catalogs(ADA).decidePrivate(id, "racks", digest, "approved", "");
			await expect(
				member.propose(id, manifest("racks", "Changed.")),
			).rejects.toMatchObject({ code: "forbidden" });
		},
	);

	it("hides a catalog from other tenants and from non-members", async () => {
		const { catalogs, id } = await company();
		await catalogs(ADA).propose(id, manifest("racks"));
		for (const outsider of [
			catalogs("idp.example/di"),
			catalogs(ADA, "globex"),
		])
			for (const attempt of [
				outsider.get(id),
				outsider.rule(id, "racks"),
				outsider.setUnlisted(id, "blocked"),
				outsider.decideShared(id, "self", "blocked", ""),
				outsider.propose(id, manifest("mine")),
				outsider.decidePrivate(
					id,
					"racks",
					`sha256:${"0".repeat(64)}`,
					"approved",
					"",
				),
			])
				await expect(attempt).rejects.toMatchObject({ code: "not-found" });
	});

	it("approves only the content the owner saw", async () => {
		const { catalogs, id } = await company();
		const own = async () =>
			(await catalogs(ADA).get(id)).entries.find(({ id }) => id === "racks");
		await catalogs(BO).propose(id, manifest("racks"));
		const seen = (await own())?.digest ?? "";
		await catalogs(BO).propose(id, manifest("racks", "Changed."));
		await expect(
			catalogs(ADA).decidePrivate(id, "racks", seen, "approved", ""),
		).rejects.toMatchObject({ code: "entry-changed" });
		await catalogs(ADA).decidePrivate(
			id,
			"racks",
			(await own())?.digest ?? "",
			"approved",
			"",
		);
		await catalogs(ADA).propose(id, manifest("racks", "Changed again."));
		expect(await own()).toMatchObject({ state: "proposed" });
	});

	it("refuses an entry it cannot use or that claims to be verified", async () => {
		const { catalogs, id } = await company();
		const ada = catalogs(ADA);
		for (const [attempt, code] of [
			[ada.propose(id, manifest("self")), "id-taken"],
			[ada.propose(id, "provider: 1"), "content-invalid"],
			[ada.decideShared(id, "nowhere", "blocked", ""), "entry-not-found"],
		] as const)
			await expect(attempt).rejects.toMatchObject({ code });
		await expect(
			ada.decideShared(id, "self", "blocked", "two\nlines"),
		).rejects.toThrow(CueConstraintError);
		expect(() =>
			parseCatalogEntry({
				kind: "template",
				id: "shop",
				title: "Shop",
				summary: "",
				content: "x",
				digest: `sha256:${"0".repeat(64)}`,
				verified: true,
			}),
		).toThrow(CueConstraintError);
	});

	it("shortens a long description and names a manifest that does not fit", async () => {
		const { catalogs, id } = await company();
		const ada = catalogs(ADA);
		await ada.propose(id, manifest("racks", `"One\\nline ${"x".repeat(400)}"`));
		const { entries } = await ada.get(id);
		const { summary } = entries.find(({ id }) => id === "racks") ?? {};
		expect(summary).toMatch(/^One line x+$/u);
		expect(summary).toHaveLength(240);
		for (const content of [
			manifest("r".repeat(65)),
			`${manifest("large")}#${"x".repeat(20_000)}`,
		])
			await expect(ada.propose(id, content)).rejects.toMatchObject({
				code: "content-invalid",
			});
	});

	it("saves changes made at once and stops at content that was altered", async () => {
		const { store, catalogs, plan, id } = await company();
		const ada = catalogs(ADA);
		await Promise.all([
			ada.decideShared(id, "self", "blocked", ""),
			ada.decideShared(id, "@hobo/other", "blocked", ""),
			ada.propose(id, manifest("racks")),
		]);
		expect((await ada.get(id)).entries.map(({ state }) => state)).toEqual([
			"blocked",
			"blocked",
			"proposed",
		]);
		await store.append(
			catalogStream("acme"),
			[
				{
					type: "catalog.PrivateEntryProposed",
					data: {
						organization: id,
						entry: {
							kind: "provider",
							id: "racks",
							title: "Our racks",
							summary: "",
							content: manifest("racks"),
							digest: `sha256:${"0".repeat(64)}`,
						},
					},
				},
			],
			{ expectedSeq: 3, tenant: "acme", actor: user(ADA) },
		);
		await expect(ada.get(id)).rejects.toMatchObject({
			code: "journal-invalid",
		});
		await expect(plan()).rejects.toMatchObject({ code: "journal-invalid" });
	});

	it("lists an organization's app only for its members and never plans on it", async () => {
		const { catalogs, id, found, plan, store } = await company();
		const other = await found("Umbra", "elsewhere", "idp.example/di");
		await catalogs(BO).propose(id, listing(), "template");
		const own = async (principal: string) =>
			(await catalogs(principal).get(id)).entries.filter(
				({ source }) => source === "private",
			);
		const [entry] = await own(CY);
		expect(entry).toMatchObject({
			kind: "template",
			id: "rota",
			title: "Staff rota",
			state: "proposed",
			provides: [],
			content: listing(),
		});
		const digest = entry?.digest ?? "";
		await expect(
			catalogs(BO).decidePrivate(
				id,
				"rota",
				digest,
				"approved",
				"",
				"template",
			),
		).rejects.toMatchObject({ code: "forbidden" });
		await expect(
			catalogs(ADA).decidePrivate(id, "rota", digest, "approved", ""),
		).rejects.toMatchObject({ code: "entry-not-found" });
		await catalogs(ADA).decidePrivate(
			id,
			"rota",
			digest,
			"approved",
			"",
			"template",
		);
		expect(await own(CY)).toMatchObject([{ state: "approved" }]);
		expect(provider(await plan())).toEqual(["self"]);
		expect(await catalogs(ADA).rule(id, "rota")).toEqual({ ruling: "unknown" });

		await expect(catalogs("idp.example/di").get(id)).rejects.toMatchObject({
			code: "not-found",
		});
		const elsewhere = await catalogs("idp.example/di").get(other);
		expect(JSON.stringify(elsewhere)).not.toContain("rota");
		const events = await collectStream(store, catalogStream("acme"));
		expect(
			events.filter(({ data }) => JSON.stringify(data).includes("rota")),
		).toHaveLength(2);
	});

	it("keeps an app and a provider with one ID apart", async () => {
		const { catalogs, id, approve } = await company();
		await approve(id, manifest("rota"));
		await catalogs(ADA).propose(id, listing(), "template");
		const { entries } = await catalogs(ADA).get(id);
		expect(
			entries
				.filter(({ source }) => source === "private")
				.map(({ kind, id: name, state }) => [kind, name, state]),
		).toEqual([
			["provider", "rota", "approved"],
			["template", "rota", "proposed"],
		]);
		expect(await catalogs(ADA).rule(id, "rota")).toEqual({
			ruling: "allowed",
			decided: true,
		});
	});

	it("needs a higher version for new app content, and approval again", async () => {
		const { catalogs, id } = await company();
		await catalogs(ADA).propose(id, listing(), "template");
		const app = async () =>
			(await catalogs(ADA).get(id)).entries.find(
				({ kind }) => kind === "template",
			);
		const digest = (await app())?.digest ?? "";
		await catalogs(ADA).decidePrivate(
			id,
			"rota",
			digest,
			"approved",
			"",
			"template",
		);
		await catalogs(ADA).propose(id, listing(), "template");
		expect((await app())?.state).toBe("approved");
		const refuses = (version: string) =>
			expect(
				catalogs(ADA).propose(
					id,
					listing({ version, outcome: "Other." }),
					"template",
				),
			).rejects.toMatchObject({
				code: "content-invalid",
				message: expect.stringContaining("/version: "),
			});
		await refuses("1.0.0");
		await refuses("1.1.0-01");
		await catalogs(ADA).propose(id, listing({ version: "1.10.0" }), "template");
		expect((await app())?.state).toBe("proposed");
		await refuses("1.0.0");
		await refuses("1.9.0");
	});

	it("keeps nothing that a repeated key hides in an app listing", async () => {
		const { catalogs, id, store } = await company();
		const hidden = listing().replace("{", '{"outcome":"password=hunter2",');
		await catalogs(ADA).propose(id, hidden, "template");
		const { entries } = await catalogs(ADA).get(id);
		const app = entries.find(({ kind }) => kind === "template");
		expect(JSON.parse(app?.content ?? "")).toEqual(JSON.parse(listing()));
		const events = await collectStream(store, catalogStream("acme"));
		expect(JSON.stringify(events.map(({ data }) => data))).not.toContain(
			"hunter2",
		);
	});

	it.each([
		[
			"an unknown version",
			listing().replace("contributed-app/v1", "contributed-app/v0"),
			"/schemaVersion",
		],
		["no health check", listing({ health: [] }), "/health"],
		["no source", listing({ source: undefined }), "/source"],
		["a claim to be verified", listing({ title: "Verified rota" }), "/title"],
		["markup", listing({ outcome: "<b>Now</b>" }), "/outcome"],
		["a pasted secret", listing({ outcome: "password=hunter2" }), "/outcome"],
	])(
		"refuses an app listing with %s and names the field",
		async (_, content, field) => {
			const { catalogs, id } = await company();
			const refusal = catalogs(ADA).propose(id, content, "template");
			await expect(refusal).rejects.toMatchObject({
				code: "content-invalid",
				message: expect.stringContaining(field),
			});
			await expect(refusal).rejects.not.toThrow("hunter2");
			const { entries } = await catalogs(ADA).get(id);
			expect(entries.some(({ source }) => source === "private")).toBe(false);
		},
	);
});
