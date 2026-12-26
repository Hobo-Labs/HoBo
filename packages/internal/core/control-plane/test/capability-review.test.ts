import { CueConstraintError } from "@hobo/core/cue";
import { featureMatcher } from "@hobo/core/provider-mapping";
import { describe, expect, it } from "vitest";
import {
	capabilityRegistryStream,
	openCapabilityReviews,
} from "../src/capability-review/index.js";
import {
	approveProviderFact,
	createEventBackedRegistry,
	matchResource,
	type RegistrableProvider,
} from "../src/index.js";
import { openOrganizations } from "../src/organizations/index.js";
import { memoryJournal } from "./support/memory-tenancy.js";

const ADA = "idp.example/ada";
const BO = "idp.example/bo";
const CY = "idp.example/cy";
const DEE = "idp.example/dee";
const REASON = "Reviewed the terms and the price";

function database(
	price = "0.10",
	features = ["sql"],
	reviewedOn = "2026-12-01",
): RegistrableProvider {
	const cost = { sku: "acme-db", unit: "hour", marginalPrice: price };
	return {
		id: "acme",
		regions: ["us-east"],
		capabilities: [
			{
				port: "database",
				satisfies: featureMatcher({ port: "database", features }),
				estimateCost: () => cost,
			},
		],
		capabilityManifest: () => ({
			providerId: "acme",
			published: {},
			capabilities: {
				capabilities: [{ port: "database", features }],
				terms: { url: "https://acme.example/terms", reviewedOn },
			},
			cost: { currency: "EUR", facts: [{ port: "database", ...cost }] },
		}),
	};
}

async function world() {
	const { journal: store } = memoryJournal();
	let issued = 0;
	const organizationsOf = (principal: string, tenant = "acme") =>
		openOrganizations({
			store,
			member: { tenant, principal },
			newId: () => `id-${++issued}`,
			mayAssignProject: async () => true,
		});
	const as = (principal: string, tenant = "acme") =>
		openCapabilityReviews({
			store,
			member: { tenant, principal },
			organizations: organizationsOf(principal, tenant),
			builtIn: ["cloudflare"],
		});
	const { id } = await organizationsOf(ADA).create("Acme");
	await organizationsOf(ADA).setMember(id, BO, "owner");
	await organizationsOf(ADA).setMember(id, CY, "operator");
	await organizationsOf(ADA).setMember(id, DEE, "viewer");
	const stream = capabilityRegistryStream("acme", id);
	const matched = async (features: string[] = []) => {
		const registry = createEventBackedRegistry({ store, streamId: stream });
		await registry.refresh();
		const outcome = matchResource(
			{
				name: "ledger",
				port: "database",
				require: features,
				prefer: [],
				negotiation: "require",
				deps: [],
				objective: "min-cost",
			},
			registry,
		);
		return outcome.ok ? outcome.decision.providerId : outcome.remediation.code;
	};
	return { store, as, id, stream, matched, organizationsOf };
}

const decision = (version: string) => ({
	providerId: "acme",
	version,
	reason: REASON,
});

describe("capability review", () => {
	it("lets the planner use a capability only once another person approves it", async () => {
		const { as, id, matched } = await world();
		const { latest } = await as(CY).request(id, database());
		expect(latest).toMatchObject({
			state: "requested",
			currency: "EUR",
			terms: { url: "https://acme.example/terms" },
		});
		expect(await matched()).toBe("capability.provider-not-approved");
		await as(BO).approve(id, decision(latest.version));
		expect(await matched()).toBe("acme");
	});

	it("never uses a refused capability", async () => {
		const { as, id, matched } = await world();
		const { latest } = await as(CY).request(id, database());
		const refused = await as(BO).reject(id, decision(latest.version));
		expect(refused.latest.state).toBe("rejected");
		expect(await matched()).toBe("capability.provider-not-approved");
		await expect(
			as(ADA).approve(id, decision(latest.version)),
		).rejects.toMatchObject({ code: "already-decided" });
	});

	it("refuses an owner's approval of a version that owner requested", async () => {
		const { as, id, matched } = await world();
		const { latest } = await as(ADA).request(id, database());
		const own = as(ADA).approve(id, decision(latest.version));
		await expect(own).rejects.toMatchObject({ code: "own-request" });
		await as(BO).reject(id, decision(latest.version));
		await as(CY).request(id, database());
		await expect(
			as(ADA).approve(id, decision(latest.version)),
		).rejects.toMatchObject({ code: "own-request" });
		expect(await matched()).toBe("capability.provider-not-approved");
	});

	it("asks for a new review of a changed version and keeps the approved one meanwhile", async () => {
		const { as, id, matched } = await world();
		const first = (await as(CY).request(id, database())).latest.version;
		await as(BO).approve(id, decision(first));
		const { latest, earlier } = await as(CY).request(
			id,
			database("9.99", ["sql", "vectors"]),
		);
		expect(latest.state).toBe("requested");
		expect(earlier).toMatchObject([{ version: first, state: "approved" }]);
		expect(await matched()).toBe("acme");
		expect(await matched(["vectors"])).toBe(
			"capability.required-not-satisfied",
		);
		await as(BO).approve(id, decision(latest.version));
		expect(await matched(["vectors"])).toBe("acme");
	});

	it("approves price, currency and terms from a single manifest", async () => {
		const { as, id, matched } = await world();
		const first = database();
		const next = database("9.99", ["sql"], "2026-12-20").capabilityManifest();
		let reads = 0;
		const { latest } = await as(CY).request(id, {
			...first,
			capabilityManifest() {
				reads += 1;
				return reads === 1
					? first.capabilityManifest()
					: { ...next, cost: { ...next.cost, currency: "USD" } };
			},
		});
		expect(latest).toMatchObject({
			definitions: [{ cost: { marginalPrice: "0.10" } }],
			currency: "EUR",
			terms: { reviewedOn: "2026-12-01" },
		});
		expect(reads).toBe(1);
		await as(BO).approve(id, decision(latest.version));
		expect((await as(CY).request(id, first)).latest).toMatchObject({
			state: "approved",
			version: latest.version,
		});
		expect(await matched()).toBe("acme");
	});

	it("checks the registered provider ID even if the caller changes it", async () => {
		const { as, id } = await world();
		const provider = { ...database(), id: "cloudflare" };
		const pending = as(CY).request(id, provider);
		provider.id = "acme";
		await expect(pending).rejects.toMatchObject({ code: "built-in" });
		expect(await as(BO).list(id)).toEqual([]);
	});

	it("treats new vendor terms as a new version", async () => {
		const { as, id } = await world();
		const first = (await as(CY).request(id, database())).latest.version;
		await as(BO).approve(id, decision(first));
		const { latest } = await as(CY).request(
			id,
			database("0.10", ["sql"], "2026-12-20"),
		);
		expect(latest).toMatchObject({
			state: "requested",
			terms: { reviewedOn: "2026-12-20" },
		});
	});

	it("refuses to approve the version a reviewer saw once a newer one is requested", async () => {
		const { as, id, matched } = await world();
		const seen = (await as(CY).request(id, database())).latest.version;
		await as(CY).request(id, database("9.99"));
		await expect(as(BO).approve(id, decision(seen))).rejects.toMatchObject({
			code: "version-changed",
		});
		expect(await matched()).toBe("capability.provider-not-approved");
	});

	it("withdraws an approved version, even while a newer one waits", async () => {
		const { as, id, matched } = await world();
		const { version } = (await as(CY).request(id, database())).latest;
		await as(BO).approve(id, decision(version));
		await as(CY).request(id, database("9.99"));
		const { latest, earlier } = await as(ADA).reject(id, decision(version));
		expect([latest.state, earlier[0]?.state]).toEqual([
			"requested",
			"rejected",
		]);
		expect(await matched()).toBe("capability.provider-not-approved");
	});

	it.each(["approve", "reject"] as const)(
		"does not retry %s against a reopened request for the same version",
		async (action) => {
			const { as, id, store, organizationsOf, matched } = await world();
			const { version } = (await as(CY).request(id, database())).latest;
			let first = true;
			const reviewer = openCapabilityReviews({
				member: { tenant: "acme", principal: BO },
				organizations: organizationsOf(BO),
				builtIn: [],
				store: {
					read: store.read,
					async append(...args) {
						if (first) {
							first = false;
							await as(ADA).reject(id, decision(version));
							await as(CY).request(id, database());
						}
						return store.append(...args);
					},
				},
			});
			await expect(
				reviewer[action](id, decision(version)),
			).rejects.toMatchObject({
				code: "version-changed",
			});
			const { latest } = await as(BO).get(id, "acme");
			expect(latest.state).toBe("requested");
			expect(latest.history.map((step) => step.action)).toEqual([
				"requested",
				"rejected",
				"requested",
			]);
			expect(await matched()).toBe("capability.provider-not-approved");
		},
	);

	it("does not restore a previous pin after a legacy approval is withdrawn", async () => {
		const { as, id, store, stream, matched } = await world();
		const first = (await as(CY).request(id, database())).latest;
		await as(BO).approve(id, decision(first.version));
		const next = (await as(CY).request(id, database("9.99"))).latest;
		await store.append(stream, [approveProviderFact("acme")], {
			expectedSeq: 3,
			tenant: "acme",
			actor: { kind: "user", id: BO },
		});
		expect((await as(ADA).get(id, "acme")).latest.state).toBe("approved");
		const { earlier } = await as(ADA).reject(id, decision(next.version));
		expect(earlier[0]?.state).toBe("replaced");
		expect(await matched()).toBe("capability.provider-not-approved");
	});

	it("does not republish a withdrawn approval when an older read finishes", async () => {
		const { store, as, id, stream } = await world();
		const { version } = (await as(CY).request(id, database())).latest;
		await as(BO).approve(id, decision(version));
		const reached = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		let first = true;
		const registry = createEventBackedRegistry({
			streamId: stream,
			store: {
				async *read(...args) {
					yield* store.read(...args);
					if (first) {
						first = false;
						reached.resolve();
						await resume.promise;
					}
				},
			},
		});
		const slow = registry.refresh();
		await reached.promise;
		await as(ADA).reject(id, decision(version));
		await registry.refresh();
		expect(registry.providers()).toEqual([]);
		resume.resolve();
		await slow;
		expect(registry.providers()).toEqual([]);
		expect(registry.held()).toEqual([
			{ providerId: "acme", ports: ["database"] },
		]);
	});

	it("records who requested and decided what, and why", async () => {
		const { store, as, id, stream } = await world();
		const { version } = (await as(CY).request(id, database())).latest;
		await as(CY).request(id, database());
		await as(BO).approve(id, decision(version));
		await as(ADA).reject(id, decision(version));
		const events = [];
		for await (const event of store.read(stream)) events.push(event);
		expect(
			events.map(({ type, actor, data }) => [type, actor.id, data]),
		).toEqual([
			["provider.Registered", CY, expect.anything()],
			["provider.Approved", BO, decision(version)],
			["provider.Rejected", ADA, decision(version)],
		]);
		expect(
			(await as(ADA).get(id, "acme")).latest.history.map(
				({ action, actor, reason }) => [action, actor.id, reason],
			),
		).toEqual([
			["requested", CY, undefined],
			["approved", BO, REASON],
			["rejected", ADA, REASON],
		]);
	});

	it.each([
		["a viewer", DEE, "acme", "forbidden", "forbidden"],
		["an operator", CY, "acme", "allowed", "forbidden"],
		["an outsider", "idp.example/eve", "acme", "not-found", "not-found"],
		["another tenant", ADA, "globex", "not-found", "not-found"],
	] as const)(
		"limits %s to what the role grants",
		async (_who, principal, tenant, reads, decides) => {
			const { store, as, id, stream } = await world();
			const { version } = (await as(BO).request(id, database())).latest;
			const person = as(principal, tenant);
			const outcome = (attempt: Promise<unknown>) =>
				attempt.then(
					() => "allowed",
					({ code }) => code,
				);
			expect(await outcome(person.list(id))).toBe(reads);
			expect(await outcome(person.get(id, "acme"))).toBe(reads);
			expect(await outcome(person.request(id, database()))).toBe(reads);
			expect(await outcome(person.approve(id, decision(version)))).toBe(
				decides,
			);
			expect(await outcome(person.reject(id, decision(version)))).toBe(decides);
			const events = [];
			for await (const event of store.read(stream)) events.push(event);
			expect(events).toHaveLength(1);
		},
	);

	it("applies a lower role to the next decision", async () => {
		const { as, id, organizationsOf } = await world();
		const { version } = (await as(CY).request(id, database())).latest;
		await organizationsOf(ADA).setMember(id, BO, "operator");
		await expect(as(BO).approve(id, decision(version))).rejects.toMatchObject({
			code: "forbidden",
		});
	});

	it("records one decision when two owners approve at once", async () => {
		const { as, id } = await world();
		const { version } = (await as(CY).request(id, database())).latest;
		const outcomes = await Promise.allSettled([
			as(ADA).approve(id, decision(version)),
			as(BO).approve(id, decision(version)),
		]);
		expect(outcomes.map(({ status }) => status).sort()).toEqual([
			"fulfilled",
			"rejected",
		]);
		expect((await as(ADA).get(id, "acme")).latest.history).toHaveLength(2);
	});

	it("refuses a decision without a reason, a built-in provider and an empty manifest", async () => {
		const { as, id } = await world();
		const { version } = (await as(CY).request(id, database())).latest;
		await expect(
			as(BO).approve(id, { ...decision(version), reason: " " }),
		).rejects.toBeInstanceOf(CueConstraintError);
		await expect(
			as(CY).request(id, { ...database(), id: "cloudflare" }),
		).rejects.toMatchObject({ code: "built-in" });
		await expect(
			as(CY).request(id, { ...database(), id: "empty", capabilities: [] }),
		).rejects.toMatchObject({ code: "nothing-to-review" });
	});
});
