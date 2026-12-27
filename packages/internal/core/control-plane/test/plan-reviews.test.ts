import type { PrincipalRef } from "@hobo/core";
import {
	parseProviderManifest,
	providerFromManifest,
} from "@hobo/manifest-provider";
import { describe, expect, it } from "vitest";
import {
	capabilityRegistryStream,
	openCapabilityReviews,
} from "../src/capability-review/index.js";
import { openCatalogAuthority, openCatalogs } from "../src/catalogs/index.js";
import {
	approveProviderFact,
	createEventBackedRegistry,
	foldRegistryStream,
	matchResource,
	type PlannerRegistry,
	registerProviderFact,
} from "../src/index.js";
import { openOrganizations } from "../src/organizations/index.js";
import { collectStream } from "../src/store/index.js";
import { registry as builtIn } from "./support/memory-gateway.js";
import { memoryJournal } from "./support/memory-tenancy.js";

const ADA = "idp.example/ada";
const BO = "idp.example/bo";
const INSTALLED = "registry:default";
const PROJECT = "shop";

const manifest = (features: string, reviewedOn = "2026-12-01") =>
	`schema: hobo.provider-manifest/v1
provider: { id: racks, displayName: Racks, homepage: "https://racks.example.com", description: Racks }
terms: { url: "https://racks.example.com/terms", reviewedOn: "${reviewedOn}" }
capabilities:
  regions: [eu]
  mappings:
    - { id: queue/racks, port: queue, resourceClass: queue, providerService: racks.queue, features: [${features}] }
`;

function provider(content: string) {
	const parsed = parseProviderManifest(content);
	if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
	return providerFromManifest(parsed.manifest);
}

async function world() {
	const { journal: store } = memoryJournal();
	let issued = 0;
	const organizationsOf = (principal: string) =>
		openOrganizations({
			store,
			member: { tenant: "acme", principal },
			newId: () => `id-${++issued}`,
			mayAssignProject: async () => true,
		});
	const { id } = await organizationsOf(ADA).create("Acme");
	const { workspaces } = await organizationsOf(ADA).createWorkspace(id, "Web");
	await organizationsOf(ADA).assignProject(
		id,
		workspaces[0]?.id ?? "",
		PROJECT,
	);
	await organizationsOf(ADA).setMember(id, BO, "owner");
	const reviews = (principal: string) =>
		openCapabilityReviews({
			store,
			member: { tenant: "acme", principal },
			organizations: organizationsOf(principal),
			builtIn: builtIn.providers(),
			installed: async () =>
				foldRegistryStream(await collectStream(store, INSTALLED)).serving,
		});
	const registry = createEventBackedRegistry({
		store,
		streamId: INSTALLED,
		base: builtIn,
	});
	const install = async (content: string) => {
		await store.append(
			INSTALLED,
			[
				registerProviderFact(provider(content)),
				approveProviderFact("racks", "yard/registry"),
			],
			{
				expectedSeq: (await collectStream(store, INSTALLED)).length,
				tenant: "hobo-dev",
				actor: { kind: "system", id: "yard/registry" },
			},
		);
		await registry.refresh();
	};
	const authority = openCatalogAuthority({ store });
	const match = (governed: PlannerRegistry, port: string) => {
		const outcome = matchResource(
			{
				name: "jobs",
				port,
				require: [],
				prefer: [],
				negotiation: "require",
				deps: [],
				objective: "min-cost",
			},
			governed,
		);
		return outcome.ok
			? outcome.decision.providerId
			: outcome.remediation.remediation;
	};
	const scope = (actor = ADA, tenant = "acme", deploymentId = PROJECT) => ({
		tenant,
		actor: { kind: "user", id: actor } satisfies PrincipalRef,
		deploymentId,
		history: [],
	});
	const planned = async (port = "queue", at = scope()) =>
		match(await authority.planning(registry, at), port);
	const catalogs = openCatalogs({
		store,
		member: { tenant: "acme", principal: ADA },
		registry,
	});
	const decide = async (
		action: "approve" | "reject",
		version: string,
		reason: string,
	) => reviews(BO)[action](id, { providerId: "racks", version, reason });
	return {
		store,
		id,
		reviews,
		registry,
		install,
		authority,
		match,
		scope,
		planned,
		catalogs,
		decide,
	};
}

describe("capability reviews in planning", () => {
	it("follows each decision about an added provider", async () => {
		const { id, reviews, install, planned, decide } = await world();
		await install(manifest("fifo"));
		expect(await planned()).toContain(
			"Acme has not reviewed racks, which was added to HoBo. Ask an owner or operator to request a review",
		);

		const { latest } = await reviews(ADA).request(
			id,
			provider(manifest("fifo")),
		);
		const { version } = latest;
		expect(await planned()).toContain(
			`Acme has not decided on racks version ${version} yet.`,
		);
		await decide("approve", version, "Good terms");
		expect(await planned()).toBe("racks");

		await decide("reject", version, "The contract ended.");
		expect(await planned()).toContain(
			`Acme withdrew its approval of racks version ${version}: The contract ended.`,
		);
		await reviews(ADA).request(id, provider(manifest("fifo")));
		expect(await planned()).toContain("withdrew its approval");
		await decide("reject", version, "Still no contract");
		expect(await planned()).toContain(
			`Acme does not allow racks version ${version}: Still no contract.`,
		);
	});

	it("covers the approved version only", async () => {
		const { id, reviews, install, planned, decide } = await world();
		await install(manifest("fifo"));
		const first = await reviews(ADA).request(id, provider(manifest("fifo")));
		await decide("approve", first.latest.version, "Good terms");
		for (const changed of [
			manifest("fifo, delay"),
			manifest("fifo", "2026-12-02"),
		]) {
			await install(changed);
			const [installed] = await reviews(ADA).installed(id);
			expect(installed?.version).not.toBe(first.latest.version);
			expect(await planned()).toContain(
				`Acme has not approved racks version ${installed?.version}. An approval covers one exact version, so this one needs a new review.`,
			);
		}
	});

	it("lets the catalog and the review each refuse", async () => {
		const { id, install, planned, catalogs, reviews, decide } = await world();
		await install(manifest("fifo"));
		expect(await catalogs.rule(id, "racks")).toMatchObject({
			ruling: "refused",
			reason: expect.stringContaining("has not reviewed racks"),
		});
		const listed = async () =>
			(await catalogs.get(id)).entries
				.filter(({ refusedInReview }) => refusedInReview)
				.map((entry) => entry.id);
		expect(await listed()).toEqual(["racks"]);
		const { latest } = await reviews(ADA).request(
			id,
			provider(manifest("fifo")),
		);
		await decide("approve", latest.version, "Good terms");
		expect(await listed()).toEqual([]);
		expect(await catalogs.rule(id, "racks")).toMatchObject({
			ruling: "allowed",
		});
		await catalogs.decideShared(id, "racks", "blocked", "No budget");
		expect(await planned()).toContain("Acme does not allow racks: No budget.");
	});

	it("needs no review for a built-in provider or outside an organization", async () => {
		const { install, planned, scope } = await world();
		await install(manifest("fifo"));
		expect(await planned("kv")).toBe(builtIn.providers()[0]);
		expect(await planned("queue", scope(ADA, "globex"))).toBe("racks");
		expect(
			await planned("queue", scope("idp.example/zoe", "acme", "own")),
		).toBe("racks");
		expect(await planned("queue", scope(ADA, "acme", "own"))).toContain(
			"Acme has not reviewed racks",
		);
	});

	it("applies a refusal where only the provider's ID is known", async () => {
		const { id, reviews, registry, authority, match, scope, decide } =
			await world();
		const yard: PlannerRegistry = {
			...registry,
			providers: () => ["racks"],
			definitions: () =>
				builtIn
					.definitions()
					.map((definition) => ({ ...definition, providerId: "racks" })),
		};
		const planned = async () =>
			match(await authority.planning(yard, scope()), "kv");
		expect(await planned()).toBe("racks");
		const { latest } = await reviews(ADA).request(
			id,
			provider(manifest("fifo")),
		);
		expect(await planned()).toBe("racks");
		await decide("reject", latest.version, "No contract");
		expect(await planned()).toContain(
			`Acme does not allow racks version ${latest.version}: No contract.`,
		);
	});

	it("needs no review for a default provider that HoBo recorded itself", async () => {
		const { store, install, authority, match, scope } = await world();
		await install(manifest("fifo"));
		const registry = createEventBackedRegistry({
			store,
			streamId: INSTALLED,
			base: builtIn,
			builtIn: ["racks"],
		});
		await registry.refresh();
		expect(match(await authority.planning(registry, scope()), "queue")).toBe(
			"racks",
		);
	});

	it("reviews the exact provider when the catalog knows it by another ID", async () => {
		const { store, id, registry, reviews, install, scope, match, decide } =
			await world();
		await install(manifest("fifo"));
		const decisionId = () => "metal";
		const options = {
			store,
			member: { tenant: "acme", principal: ADA },
			registry,
			decisionId,
		};
		const catalogs = openCatalogs(options);
		const authority = openCatalogAuthority(options);
		const planned = async () =>
			match(await authority.planning(registry, scope()), "queue");
		const flagged = async () =>
			(await catalogs.get(id)).entries.map((entry) => [
				entry.id,
				entry.refusedInReview,
			]);
		expect(await planned()).toContain("has not reviewed racks");
		expect(await flagged()).toEqual([["metal", true]]);
		const { latest } = await reviews(ADA).request(
			id,
			provider(manifest("fifo")),
		);
		await decide("approve", latest.version, "Good terms");
		expect(await planned()).toBe("racks");
		expect(await flagged()).toEqual([["metal", false]]);
	});

	it("refuses planning when a decision cannot be read", async () => {
		const { store, id, install, planned } = await world();
		await install(manifest("fifo"));
		await store.append(
			capabilityRegistryStream("acme", id),
			[approveProviderFact("racks")],
			{
				expectedSeq: 0,
				tenant: "globex",
				actor: { kind: "user", id: "idp.example/eve" },
			},
		);
		await expect(planned()).rejects.toMatchObject({ code: "journal-invalid" });
	});

	it("still removes what runs on a refused provider", async () => {
		const { registry, install, authority, match, scope } = await world();
		await install(manifest("fifo"));
		const running = {
			...scope(),
			running: new Map([["jobs", { id: "racks" }]]),
		};
		expect(
			match(await authority.planning(registry, running), "queue"),
		).toContain("Acme has not reviewed racks");
		expect(match(await authority.teardown(registry, running), "queue")).toBe(
			"racks",
		);
	});

	it("applies a refusal to the organization's own catalog entry", async () => {
		const { id, reviews, planned, catalogs, decide } = await world();
		const content = manifest("fifo");
		await catalogs.propose(id, content);
		const { entries } = await catalogs.get(id);
		const digest = entries.find((entry) => entry.id === "racks")?.digest ?? "";
		await catalogs.decidePrivate(id, "racks", digest, "approved", "");
		expect(await planned()).toBe("racks");
		const { latest } = await reviews(ADA).request(id, provider(content));
		expect(await planned()).toBe("racks");
		await decide("reject", latest.version, "No contract");
		expect(await planned()).toContain(
			`Acme does not allow racks version ${latest.version}: No contract.`,
		);
		expect((await catalogs.get(id)).entries).toContainEqual(
			expect.objectContaining({ id: "racks", refusedInReview: true }),
		);
	});

	it("reviews the installed version without its manifest", async () => {
		const { id, reviews, install, planned, decide } = await world();
		await install(manifest("fifo"));
		const [installed] = await reviews(ADA).installed(id);
		const version = installed?.version ?? "";
		await expect(
			reviews(ADA).requestInstalled(id, {
				providerId: "racks",
				version: "old",
			}),
		).rejects.toMatchObject({ code: "version-changed" });
		await expect(
			reviews(ADA).requestInstalled(id, { providerId: "nobody", version }),
		).rejects.toMatchObject({ code: "not-found" });
		await expect(
			reviews("idp.example/zoe").requestInstalled(id, {
				providerId: "racks",
				version,
			}),
		).rejects.toThrow("not found");
		const { latest } = await reviews(ADA).requestInstalled(id, {
			providerId: "racks",
			version,
		});
		expect(latest).toMatchObject({
			version,
			terms: { url: "https://racks.example.com/terms" },
		});
		expect(await reviews(ADA).installed(id)).toEqual([]);
		await expect(
			reviews(ADA).approve(id, {
				providerId: "racks",
				version,
				reason: "Mine",
			}),
		).rejects.toMatchObject({ code: "own-request" });
		await decide("approve", version, "Good terms");
		expect(await planned()).toBe("racks");
	});
});
