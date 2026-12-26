import type { EventInput, PrincipalRef } from "@hobo/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { desiredSpecHash } from "../src/orchestrator/index.js";
import {
	openOrganizations,
	organizationPersonalData,
} from "../src/organizations/index.js";
import { collectStream } from "../src/store/index.js";
import {
	openTenantEstate,
	type TenantEstateOptions,
	type TenantEstateReading,
} from "../src/tenant-estate/index.js";
import {
	createTenantKeyWrapper,
	createTenantLifecycle,
	type PersonalDataPolicy,
} from "../src/tenant-lifecycle/index.js";
import { memoryJournal, memoryKeys } from "./support/memory-tenancy.js";

const YARD: PrincipalRef = { kind: "system", id: "yard" };
const WRITTEN = Date.parse("2026-12-01T00:00:00.000Z");

function harness(
	options: Partial<TenantEstateOptions> = {},
	personalData: PersonalDataPolicy = () => [],
) {
	const { journal, backup, restore } = memoryJournal();
	const { keys } = memoryKeys();
	const clock = { ms: WRITTEN + 60_000 };
	const lifecycle = createTenantLifecycle({
		journal,
		keys,
		wrapper: createTenantKeyWrapper(new Uint8Array(32).fill(7)),
		operator: { tenant: "operator", actor: YARD },
		personalData,
		clock: { now: () => "2026-12-02T00:00:00.000Z" },
	});
	const { store } = lifecycle;
	const reported: string[] = [];
	const estate = openTenantEstate({
		journal,
		store,
		keys,
		operatorTenant: "operator",
		now: () => clock.ms,
		report: ({ message }) => reported.push(message),
		...options,
	});
	async function record(
		tenant: string,
		deploymentId: string,
		...facts: readonly (readonly [string, EventInput["data"]?])[]
	) {
		const streamId = `deployment:${deploymentId}`;
		await store.append(
			streamId,
			facts.map(([type, data]) => ({
				type,
				data: { deploymentId, ...(data as object) },
			})),
			{
				expectedSeq: (await collectStream(store, streamId)).length,
				tenant,
				actor: YARD,
			},
		);
	}
	return {
		journal,
		backup,
		restore,
		keys,
		clock,
		lifecycle,
		store,
		reported,
		estate,
		record,
	};
}

const PLANNED = [
	"deployment.Planned",
	{
		planHash: "p",
		plan: { resources: [{ name: "web" }, { name: "db" }] },
	},
] as const;
const DEPLOYED = ["deployment.Deployed"] as const;
const provisioned = (resourceId: string) =>
	["resource.Provisioned", { resourceId }] as const;
const failed = ["resource.Failed", { resourceId: "db", reason: "x" }] as const;

const tenantsOf = (reading: TenantEstateReading) =>
	reading.state === "unavailable" ? [] : reading.tenants;
const conditionsOf = (reading: TenantEstateReading) =>
	Object.fromEntries(
		tenantsOf(reading).flatMap(({ deployments }) =>
			(deployments === "unreadable" ? [] : deployments).map((entry) => [
				entry.deploymentId,
				entry.condition,
			]),
		),
	);

it("reports only what the journal supports as going to plan", async () => {
	const h = harness();
	await h.record(
		"acme",
		"good",
		PLANNED,
		provisioned("web"),
		provisioned("db"),
		DEPLOYED,
	);
	await h.record("acme", "partial", PLANNED, provisioned("web"), DEPLOYED);
	await h.record("acme", "broken", PLANNED, failed);
	await h.record("acme", "busy", PLANNED, [
		"resource.Provisioning",
		{ resourceId: "web" },
	]);
	await h.record("acme", "imported", [
		"deployment.Imported",
		{ bindleHash: "b", resources: ["web"] },
	]);
	await h.record("acme", "refused", [
		"deployment.PlanRejected",
		{ reason: "none", remediations: [] },
	]);
	await h.record("acme", "gone", PLANNED, [
		"deployment.RolledBack",
		{ reason: "asked", targetSetId: "0" },
	]);
	await h.record("acme", "odd", ["deployment.Noted"]);
	const expected = {
		good: "as-planned",
		partial: "needs-attention",
		broken: "needs-attention",
		busy: "changing",
		imported: "unknown",
		refused: "needs-attention",
		gone: "ended",
		odd: "unknown",
	};
	expect(conditionsOf(await h.estate.read())).toEqual(expected);
	h.clock.ms = WRITTEN + 3_600_000;
	expect(conditionsOf(await h.estate.read())).toEqual({
		...expected,
		busy: "stalled",
	});
});

it("counts a tenant's organizations without naming anybody", async () => {
	const h = harness();
	let ids = 0;
	const ada = openOrganizations({
		store: h.store,
		member: { tenant: "acme", principal: "idp.example/ada" },
		newId: () => `id-${++ids}`,
		mayAssignProject: async () => true,
	});
	const first = await ada.create("Secret plans");
	await ada.create("Second");
	await ada.setMember(first.id, "idp.example/bo", "viewer");
	const { workspaces } = await ada.createWorkspace(first.id, "Main");
	await ada.assignProject(first.id, workspaces[0]?.id ?? "", "shop");
	const reading = await h.estate.read();
	expect(tenantsOf(reading)).toMatchObject([
		{
			tenant: "acme",
			lifecycle: { state: "open" },
			totals: { organizations: 2, workspaces: 1, projects: 1, members: 2 },
		},
	]);
	expect(JSON.stringify(reading)).not.toMatch(/ada|Secret/u);
});

it("follows new events and drops an erased tenant's records", async () => {
	const h = harness();
	await h.record("acme", "shop", PLANNED);
	await h.record("globex", "blog", PLANNED);
	await h.estate.read();
	await h.record("acme", "shop", failed);
	expect(conditionsOf(await h.estate.read())).toEqual({
		shop: "needs-attention",
		blog: "changing",
	});
	await h.lifecycle.close("acme");
	const closed = tenantsOf(await h.estate.read());
	expect(closed.map(({ tenant }) => tenant)).toEqual(["acme", "globex"]);
	expect(closed[0]?.lifecycle.state).toBe("closed");
	await h.lifecycle.erase({
		tenant: "acme",
		confirm: "acme",
		statement: "waiver:asked",
	});
	const reading = await h.estate.read();
	expect(tenantsOf(reading)[0]).toMatchObject({
		lifecycle: { state: "erased" },
		deployments: [],
	});
	expect(conditionsOf(reading)).toEqual({ blog: "changing" });
});

it("starts over when the journal was replaced by a backup", async () => {
	const h = harness();
	await h.record("acme", "shop", PLANNED);
	const backup = h.backup();
	await h.record("acme", "lost", PLANNED);
	await h.record("acme", "lost", failed);
	expect(Object.keys(conditionsOf(await h.estate.read()))).toEqual([
		"lost",
		"shop",
	]);
	h.restore(backup);
	expect(conditionsOf(await h.estate.read())).toEqual({ shop: "changing" });
	h.restore([]);
	expect(tenantsOf(await h.estate.read())).toEqual([]);
});

const RESOURCE = { name: "web", port: "compute", provider: "p", deps: [] };
const planOf = (...resources: (typeof RESOURCE)[]) =>
	[
		"deployment.Planned",
		{ planHash: "p", plan: { resources, dependencyOrder: [] } },
	] as const;
const REQUESTED = ["deployment.Requested", { bindleHash: "b" }] as const;
const built = [
	"resource.Provisioned",
	{ resourceId: "web", specHash: desiredSpecHash(RESOURCE) },
] as const;

it("knows an unchanged redeploy from a change that has not run", async () => {
	const h = harness();
	const live = [planOf(RESOURCE), built, DEPLOYED, REQUESTED] as const;
	await h.record("acme", "same", ...live, planOf(RESOURCE));
	await h.record(
		"acme",
		"waiting",
		...live,
		planOf({ ...RESOURCE, provider: "q" }),
	);
	await h.record(
		"acme",
		"smaller",
		planOf(RESOURCE),
		built,
		provisioned("db"),
		DEPLOYED,
		REQUESTED,
		planOf(RESOURCE),
	);
	h.clock.ms += 3_600_000;
	expect(conditionsOf(await h.estate.read())).toEqual({
		smaller: "needs-attention",
		same: "as-planned",
		waiting: "stalled",
	});
});

it("judges what HoBo CD realizes without a plan by its resources", async () => {
	const h = harness();
	const destroyed = ["resource.Destroyed", { resourceId: "web" }] as const;
	await h.record("acme", "cd.shop.2", provisioned("web"), DEPLOYED);
	await h.record("acme", "cd.shop.1", provisioned("web"), DEPLOYED, destroyed);
	await h.record("acme", "cd.shop.3", provisioned("web"), DEPLOYED, failed);
	await h.record(
		"acme",
		"cd.shop.4",
		provisioned("web"),
		provisioned("db"),
		DEPLOYED,
		destroyed,
	);
	await h.record("acme", "shop", ["deployment.Held"], ["deployment.Claimed"]);
	expect(conditionsOf(await h.estate.read())).toEqual({
		"cd.shop.1": "ended",
		"cd.shop.2": "unknown",
		"cd.shop.3": "needs-attention",
		"cd.shop.4": "unknown",
	});
	expect(h.reported).toEqual([]);
});

it("lists each application release", async () => {
	const h = harness();
	const release = (generation: string, ...types: string[]) =>
		h.store.append(
			`release:shop:${generation}`,
			types.map((type) => ({
				type,
				data: {
					deploymentId: "shop",
					resourceId: "web",
					plan: { resources: [{ name: "web" }] },
				},
			})),
			{ expectedSeq: 0, tenant: "acme", actor: YARD },
		);
	await release("g1", "deployment.Planned", "deployment.RolledBack");
	await release("g2", "deployment.Planned", "resource.Provisioning");
	await release(
		"g3",
		"deployment.Planned",
		"resource.Provisioned",
		"deployment.Deployed",
		"resource.Destroyed",
	);
	expect(tenantsOf(await h.estate.read())[0]?.deployments).toMatchObject([
		{ deploymentId: "shop", release: "g1", condition: "ended" },
		{ deploymentId: "shop", release: "g2", condition: "changing" },
		{ deploymentId: "shop", release: "g3", condition: "changing" },
	]);
});

it("stops counting an erased person", async () => {
	const h = harness({}, organizationPersonalData);
	const bo = "idp.example/bo";
	const ada = openOrganizations({
		store: h.store,
		member: { tenant: "acme", principal: "idp.example/ada" },
		newId: () => "one",
		mayAssignProject: async () => true,
	});
	const { id } = await ada.create("Acme");
	await ada.setMember(id, bo, "viewer");
	const members = async () =>
		tenantsOf(await h.estate.read()).map(({ totals }) => totals);
	expect(await members()).toMatchObject([{ members: 2 }]);
	await h.record("acme", "shop", ["subject.ErasureRequested", { subject: bo }]);
	await h.lifecycle.processErasures();
	expect(await members()).toMatchObject([{ members: 1 }]);
});

it("keeps one unreadable tenant apart and tries it again", async () => {
	const h = harness();
	await h.record("acme", "shop", PLANNED);
	await h.record("globex", "blog", PLANNED);
	const { find } = h.keys;
	h.keys.find = async (scope) => {
		if (scope.tenant === "acme") throw new Error("the key is malformed");
		return find(scope);
	};
	const broken = await h.estate.read();
	expect(broken.state).toBe("current");
	expect(tenantsOf(broken)[0]?.deployments).toMatchObject([
		{ condition: "unknown", status: "unreadable" },
	]);
	expect(conditionsOf(broken).blog).toBe("changing");
	expect(h.reported).toHaveLength(1);
	h.keys.find = find;
	expect(conditionsOf(await h.estate.read()).shop).toBe("changing");
});

it("does not call a tenant open when closures cannot be read", async () => {
	const { keys } = memoryKeys();
	const h = harness({
		keys: {
			...keys,
			closures: () => {
				throw new Error("the key store is down");
			},
		},
	});
	await h.record("acme", "shop", PLANNED);
	expect(tenantsOf(await h.estate.read())[0]?.lifecycle).toEqual({
		state: "unknown",
	});
});

describe("when the journal does not answer", () => {
	beforeEach(() => void vi.useFakeTimers());
	afterEach(() => void vi.useRealTimers());

	it("shows nothing at first and the last reading as stale afterwards", async () => {
		const h = harness();
		const { readAll } = h.journal;
		const down: typeof readAll = () => {
			throw new Error("the journal is down");
		};
		h.journal.readAll = down;
		expect(await h.estate.read()).toEqual({ state: "unavailable" });
		h.journal.readAll = readAll;
		await h.record("acme", "shop", PLANNED);
		await h.estate.read();
		const observedAtMs = h.clock.ms;
		h.clock.ms += 5_000;
		h.journal.readAll = down;
		expect(await h.estate.read()).toMatchObject({
			state: "stale",
			observedAtMs,
			tenants: [{ tenant: "acme" }],
		});
		expect(h.reported).toEqual(["the journal is down", "the journal is down"]);
	});

	it("keeps what it knew through an outage in the middle of a reading", async () => {
		const h = harness();
		await h.record("acme", "shop", PLANNED);
		await h.record("globex", "blog", PLANNED);
		await h.estate.read();
		await h.record("acme", "shop", failed);
		await h.lifecycle.close("globex");
		const { read, readAll } = h.journal;
		h.journal.read = () => {
			h.journal.readAll = () => {
				throw new Error("the connection dropped");
			};
			throw new Error("the connection dropped");
		};
		h.clock.ms += 2 * 3_600_000;
		const reading = await h.estate.read();
		expect(reading.state).toBe("stale");
		expect(conditionsOf(reading)).toEqual({
			shop: "changing",
			blog: "changing",
		});
		expect(tenantsOf(reading)[1]?.lifecycle.state).toBe("closed");
		Object.assign(h.journal, { read, readAll });
		expect(conditionsOf(await h.estate.read())).toEqual({
			shop: "needs-attention",
			blog: "stalled",
		});
	});

	it("forgets an erased tenant even while the journal is down", async () => {
		const h = harness();
		await h.record("acme", "shop", PLANNED);
		await h.estate.read();
		await h.lifecycle.close("acme");
		await h.lifecycle.erase({
			tenant: "acme",
			confirm: "acme",
			statement: "waiver:asked",
		});
		h.journal.readAll = () => {
			throw new Error("the journal is down");
		};
		expect(await h.estate.read()).toMatchObject({
			state: "stale",
			tenants: [{ lifecycle: { state: "erased" }, deployments: [] }],
		});
	});

	it("does not restore erased records when the journal recovers before the keys", async () => {
		const h = harness();
		const ada = openOrganizations({
			store: h.store,
			member: { tenant: "acme", principal: "idp.example/ada" },
			newId: () => "one",
			mayAssignProject: async () => true,
		});
		await ada.create("Acme");
		await h.record("acme", "shop", PLANNED);
		await h.record("globex", "blog", PLANNED);
		const first = await h.estate.read();
		expect(tenantsOf(first)[0]?.totals).toMatchObject({ members: 1 });
		expect(conditionsOf(first).shop).toBe("changing");
		await h.record("acme", "pending", PLANNED);
		await h.lifecycle.close("acme");
		await h.lifecycle.erase({
			tenant: "acme",
			confirm: "acme",
			statement: "waiver:asked",
		});
		const { readAll } = h.journal;
		h.journal.readAll = () => {
			throw new Error("the journal is down");
		};
		const empty = { deployments: [], totals: { organizations: 0, members: 0 } };
		const stale = await h.estate.read();
		expect(stale.state).toBe("stale");
		expect(tenantsOf(stale)[0]).toMatchObject(empty);
		h.journal.readAll = readAll;
		h.keys.closures = () => {
			throw new Error("the key store is down");
		};
		const reads = vi.spyOn(h.journal, "read");
		const current = await h.estate.read();
		expect(current.state).toBe("current");
		expect(tenantsOf(current)[0]).toMatchObject({
			tenant: "acme",
			lifecycle: { state: "unknown" },
			deployments: "unreadable",
			totals: "unreadable",
		});
		expect(conditionsOf(current)).toEqual({});
		expect(reads).not.toHaveBeenCalled();
	});

	it.each(["closures", "tombstones"] as const)(
		"withholds cached details until %s yields the first record",
		async (scan) => {
			const h = harness();
			await h.record("acme", "shop", PLANNED);
			expect(conditionsOf(await h.estate.read())).toEqual({ shop: "changing" });
			await h.lifecycle.close("acme");
			await h.lifecycle.erase({
				tenant: "acme",
				confirm: "acme",
				statement: "waiver:asked",
			});
			const gate = Promise.withResolvers<void>();
			const { closures, tombstones } = h.keys;
			if (scan === "closures") {
				h.keys.closures = async function* () {
					await gate.promise;
					yield* closures();
				};
			} else {
				h.keys.tombstones = async function* () {
					await gate.promise;
					yield* tombstones();
				};
			}
			const readers = Promise.all([h.estate.read(), h.estate.read()]);
			await vi.advanceTimersByTimeAsync(10_000);
			const results = await readers;
			gate.resolve();
			for (const reading of results)
				expect(reading).toMatchObject({
					state: "stale",
					tenants: [
						{
							tenant: "acme",
							lifecycle: { state: "unknown" },
							deployments: "unreadable",
							totals: "unreadable",
						},
					],
				});
			expect(tenantsOf(await h.estate.read())[0]).toMatchObject({
				lifecycle: { state: "erased" },
				deployments: [],
			});
		},
	);

	it("redacts the stale reading as soon as a tenant tombstone arrives", async () => {
		const h = harness();
		await h.record("acme", "shop", PLANNED);
		await h.estate.read();
		await h.lifecycle.close("acme");
		await h.lifecycle.erase({
			tenant: "acme",
			confirm: "acme",
			statement: "waiver:asked",
		});
		const gate = Promise.withResolvers<void>();
		const { tombstones } = h.keys;
		h.keys.tombstones = async function* () {
			yield* tombstones();
			await gate.promise;
		};
		const waiting = h.estate.read();
		await vi.advanceTimersByTimeAsync(10_000);
		expect(await waiting).toMatchObject({
			state: "stale",
			tenants: [{ tenant: "acme", deployments: [] }],
		});
		gate.resolve();
		expect(tenantsOf(await h.estate.read())[0]).toMatchObject({
			lifecycle: { state: "erased" },
			deployments: [],
		});
	});

	it("waits for a complete tombstone scan before opening even sealed streams", async () => {
		const h = harness();
		await h.record("acme", "shop", PLANNED);
		await h.record("acme", "other", PLANNED);
		await h.record("globex", "blog", PLANNED);
		await h.lifecycle.close("acme");
		await h.lifecycle.erase({
			tenant: "acme",
			confirm: "acme",
			statement: "waiver:asked",
		});
		const { tombstones } = h.keys;
		h.keys.tombstones = () => {
			throw new Error("cannot list tombstones");
		};
		const reads = vi.spyOn(h.journal, "read");
		const reading = await h.estate.read();
		expect(reading.state).toBe("current");
		expect(tenantsOf(reading)[0]).toMatchObject({
			tenant: "acme",
			lifecycle: { state: "unknown" },
			deployments: "unreadable",
			totals: "unreadable",
		});
		expect(conditionsOf(reading)).toEqual({});
		expect(reads).not.toHaveBeenCalled();
		h.keys.tombstones = tombstones;
		expect(conditionsOf(await h.estate.read())).toEqual({ blog: "changing" });
		expect(h.reported).toEqual(["cannot list tombstones"]);
	});

	it("defers unsealed deployments until a lifecycle scan can clear them", async () => {
		const h = harness();
		for (const tenant of ["acme", "globex"]) {
			await h.journal.append(
				`deployment:${tenant}`,
				[{ type: PLANNED[0], data: { deploymentId: tenant, ...PLANNED[1] } }],
				{ expectedSeq: 0, tenant, actor: YARD },
			);
		}
		await h.lifecycle.close("acme");
		await h.lifecycle.erase({
			tenant: "acme",
			confirm: "acme",
			statement: "waiver:asked",
		});
		const { tombstones } = h.keys;
		h.keys.tombstones = () => {
			throw new Error("cannot list tombstones");
		};
		const reads = vi.spyOn(h.journal, "read");
		const first = await h.estate.read();
		expect(tenantsOf(first)).toMatchObject([
			{ lifecycle: { state: "unknown" }, deployments: "unreadable" },
			{ lifecycle: { state: "unknown" }, deployments: "unreadable" },
		]);
		expect(reads).not.toHaveBeenCalled();
		h.keys.tombstones = tombstones;
		const next = await h.estate.read();
		expect(conditionsOf(next)).toEqual({ globex: "changing" });
		expect(tenantsOf(next)[0]?.lifecycle.state).toBe("erased");
		expect(reads).toHaveBeenCalledTimes(1);
	});

	it("withholds cached details when neither store can be read", async () => {
		const h = harness();
		await h.record("acme", "shop", PLANNED);
		expect(conditionsOf(await h.estate.read()).shop).toBe("changing");
		const { closures } = h.keys;
		const { readAll } = h.journal;
		h.keys.closures = () => {
			throw new Error("the key store is down");
		};
		h.journal.readAll = () => {
			throw new Error("the journal is down");
		};
		expect(await h.estate.read()).toMatchObject({
			state: "stale",
			tenants: [{ lifecycle: { state: "unknown" }, deployments: "unreadable" }],
		});
		h.keys.closures = closures;
		h.journal.readAll = readAll;
		expect(conditionsOf(await h.estate.read()).shop).toBe("changing");
	});

	it("does not call a tenant open when its erasure is found during the first reading", async () => {
		const h = harness();
		await h.record("acme", "shop", PLANNED);
		await h.lifecycle.close("acme");
		await h.lifecycle.erase({
			tenant: "acme",
			confirm: "acme",
			statement: "waiver:asked",
		});
		const { closures, tombstones } = h.keys;
		h.keys.closures = async function* () {};
		h.keys.tombstones = async function* () {};
		expect(tenantsOf(await h.estate.read())[0]).toMatchObject({
			lifecycle: { state: "unknown" },
			deployments: "unreadable",
			totals: "unreadable",
		});
		Object.assign(h.keys, { closures, tombstones });
		expect(tenantsOf(await h.estate.read())[0]).toMatchObject({
			lifecycle: { state: "erased" },
			deployments: [],
		});
	});

	it("survives a report that fails", async () => {
		const h = harness({
			report: () => {
				throw new Error("the log is down");
			},
		});
		const { readAll } = h.journal;
		h.journal.readAll = () => {
			throw new Error("the journal is down");
		};
		expect(await h.estate.read()).toEqual({ state: "unavailable" });
		h.journal.readAll = readAll;
		expect((await h.estate.read()).state).toBe("current");
	});

	it("recovers from a store that never answers", async () => {
		const h = harness();
		await h.record("acme", "shop", PLANNED);
		const { readAll } = h.journal;
		h.journal.readAll = async function* () {
			yield await new Promise<never>(() => {});
		};
		const stuck = h.estate.read();
		await vi.advanceTimersByTimeAsync(30_000);
		expect(await stuck).toEqual({ state: "unavailable" });
		expect(h.reported).toEqual(["a store stopped answering"]);
		h.journal.readAll = readAll;
		expect((await h.estate.read()).state).toBe("current");
	});

	it("shares one lifecycle scan across readers starting together", async () => {
		const h = harness();
		await h.record("acme", "shop", PLANNED);
		const scans = vi.spyOn(h.keys, "tombstones");
		const readings = await Promise.all([h.estate.read(), h.estate.read()]);
		for (const reading of readings)
			expect(conditionsOf(reading)).toEqual({ shop: "changing" });
		expect(scans).toHaveBeenCalledTimes(1);
	});

	it("checks erasures once more for readers joining after the lifecycle scan", async () => {
		const h = harness();
		await h.record("acme", "shop", PLANNED);
		await h.record("globex", "blog", PLANNED);
		expect(conditionsOf(await h.estate.read()).shop).toBe("changing");
		const following = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const { readAll } = h.journal;
		h.journal.readAll = async function* (page) {
			following.resolve();
			await gate.promise;
			yield* readAll(page);
		};
		const early = h.estate.read();
		await following.promise;
		h.journal.readAll = readAll;
		await h.lifecycle.close("acme");
		await h.lifecycle.erase({
			tenant: "acme",
			confirm: "acme",
			statement: "waiver:asked",
		});
		const scans = vi.spyOn(h.keys, "tombstones");
		const joined = Promise.all([h.estate.read(), h.estate.read()]);
		gate.resolve();
		for (const reading of await joined) {
			expect(tenantsOf(reading)[0]).toMatchObject({
				tenant: "acme",
				lifecycle: { state: "erased" },
				deployments: [],
			});
			expect(conditionsOf(reading)).toEqual({ blog: "changing" });
		}
		await early;
		expect(scans).toHaveBeenCalledTimes(1);
	});

	it("withholds details when a joined read outlasts its deadline", async () => {
		const h = harness();
		await h.record("acme", "shop", PLANNED);
		await h.estate.read();
		const following = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const { readAll } = h.journal;
		h.journal.readAll = async function* (page) {
			following.resolve();
			await gate.promise;
			yield* readAll(page);
		};
		const early = h.estate.read();
		await following.promise;
		const joined = h.estate.read();
		await vi.advanceTimersByTimeAsync(10_000);
		expect(await joined).toMatchObject({
			state: "stale",
			tenants: [{ lifecycle: { state: "unknown" }, deployments: "unreadable" }],
		});
		await early;
		gate.resolve();
		expect(conditionsOf(await h.estate.read()).shop).toBe("changing");
	});

	it("does not pass off an old refresh as a current reading", async () => {
		const h = harness();
		await h.record("acme", "shop", PLANNED);
		const { readAll } = h.journal;
		const gate = Promise.withResolvers<void>();
		h.journal.readAll = async function* (page) {
			await gate.promise;
			yield* readAll(page);
		};
		const first = h.estate.read();
		h.clock.ms += 11_000;
		const joined = h.estate.read();
		gate.resolve();
		expect((await first).state).toBe("current");
		expect((await joined).state).toBe("stale");
		expect((await h.estate.read()).state).toBe("current");
	});

	it("answers within its deadline and reads the journal once", async () => {
		const h = harness();
		await h.record("acme", "shop", PLANNED);
		const { readAll } = h.journal;
		const gate = Promise.withResolvers<void>();
		let reads = 0;
		h.journal.readAll = async function* (page) {
			reads += 1;
			await gate.promise;
			yield* readAll(page);
		};
		const slow = Promise.all([h.estate.read(), h.estate.read()]);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(await slow).toEqual([
			{ state: "unavailable" },
			{ state: "unavailable" },
		]);
		gate.resolve();
		expect(tenantsOf(await h.estate.read())).toHaveLength(1);
		expect(reads).toBe(1);
	});
});

it("does not report an empty estate when the first lifecycle scan fails", async () => {
	const h = harness();
	h.keys.closures = () => {
		throw new Error("offline");
	};
	expect(await h.estate.read()).toEqual({ state: "unavailable" });
});

it("keeps tenants known only from closures across repeated incomplete scans", async () => {
	const h = harness();
	await h.keys.close({ tenant: "acme", closedAt: "2026-12-02T00:00:00.000Z" });
	await h.keys.close({
		tenant: "globex",
		closedAt: "2026-12-02T00:00:00.000Z",
	});
	const first = await h.estate.read();
	expect(tenantsOf(first).map(({ tenant }) => tenant)).toEqual([
		"acme",
		"globex",
	]);
	const { closures } = h.keys;
	h.keys.closures = async function* () {
		for await (const closure of closures()) {
			yield closure;
			throw new Error("offline");
		}
	};
	for (let retry = 0; retry < 2; retry++) {
		h.clock.ms += 5000;
		const reading = await h.estate.read();
		expect(reading).toMatchObject({
			state: "stale",
			tenants: ["acme", "globex"].map((tenant) => ({
				tenant,
				lifecycle: { state: "unknown" },
				deployments: "unreadable",
				totals: "unreadable",
			})),
		});
	}
	h.keys.closures = closures;
	expect(await h.estate.read()).toMatchObject({
		state: "current",
		tenants: [
			{ tenant: "acme", lifecycle: { state: "closed" } },
			{ tenant: "globex", lifecycle: { state: "closed" } },
		],
	});
});
