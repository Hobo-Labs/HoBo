import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { CLOUD_EVENTS } from "@hobo/control-plane";
import type {
	TenantDeployment,
	TenantEstateReading,
	TenantSummary,
} from "@hobo/control-plane/tenant-estate";
import { createRuntimeLocalEventStore } from "@hobo/runtime-local";
import { describe, expect, it, onTestFinished } from "vitest";
import {
	consoleAdminPages,
	joinEstates,
	openHostEstate,
} from "../src/console-admin.js";

const SHOP: TenantDeployment = {
	deploymentId: "shop",
	condition: "changing",
	status: "requested",
	resources: {},
	lastEventAt: "2026-12-02T00:00:00.000Z",
};
const NOBODY = { organizations: 0, workspaces: 0, projects: 0, members: 0 };

const summary = (
	tenant: string,
	fields: Partial<TenantSummary>,
): TenantSummary => ({
	tenant,
	lifecycle: { state: "open" },
	lastEventAt: undefined,
	deployments: [],
	totals: NOBODY,
	...fields,
});

const reading = (
	tenants: readonly TenantSummary[],
	observedAtMs = 2,
	state: "current" | "stale" = "current",
): TenantEstateReading => ({ state, observedAtMs, tenants });

const joined = (
	deployments: TenantEstateReading,
	organizations: TenantEstateReading,
) =>
	joinEstates(
		{ read: async () => deployments },
		{ read: async () => organizations },
	).read();

describe("one reading from the deployment and organization journals", () => {
	it("takes deployments from one and members from the other", async () => {
		const totals = { ...NOBODY, organizations: 1, members: 3 };
		const early = "2026-12-01T00:00:00.000Z";
		const late = "2026-12-02T00:00:00.000Z";
		expect(
			await joined(
				reading([
					summary("globex", { deployments: [SHOP], lastEventAt: late }),
					summary("acme", { deployments: "unreadable", lastEventAt: early }),
				]),
				reading([
					summary("acme", { totals, lastEventAt: late }),
					summary("camp", { totals: "unreadable" }),
				]),
			),
		).toEqual(
			reading([
				summary("acme", {
					deployments: "unreadable",
					totals,
					lastEventAt: late,
				}),
				summary("camp", { totals: "unreadable" }),
				summary("globex", { deployments: [SHOP], lastEventAt: late }),
			]),
		);
	});

	it("leaves out a tenant that has neither", async () => {
		const read = await joined(
			reading([summary("acme", {}), summary("internal", {})]),
			reading([summary("acme", {})]),
		);
		expect(read).toEqual(reading([summary("acme", {})]));
	});

	it("is only as fresh as the older half", async () => {
		const expected = { state: "stale", observedAtMs: 1 };
		expect(await joined(reading([], 1, "stale"), reading([]))).toMatchObject(
			expected,
		);
		expect(await joined(reading([]), reading([], 1, "stale"))).toMatchObject(
			expected,
		);
	});

	it("is unavailable while either half is", async () => {
		const gone = { state: "unavailable" } as const;
		expect(await joined(gone, reading([]))).toEqual(gone);
		expect(await joined(reading([]), gone)).toEqual(gone);
	});
});

it("lets other requests run while it reads a long journal", async () => {
	const directory = await mkdtemp(join(tmpdir(), "hobo-console-admin-"));
	const store = createRuntimeLocalEventStore({ dataDir: directory });
	onTestFinished(async () => {
		store.close();
		await rm(directory, { recursive: true, force: true });
	});
	const type = CLOUD_EVENTS.DeploymentRequested;
	for (let shop = 0; shop < 60; shop++)
		await store.append(
			`deployment:shop-${shop}`,
			[{ type, data: { deploymentId: `shop-${shop}`, tenant: "acme" } }],
			{ expectedSeq: 0, tenant: "acme", actor: { kind: "user", id: "ada" } },
		);
	const estate = openHostEstate({
		operatorTenant: "yard-operators",
		deployments: store,
		organizations: store,
		report: (error) => {
			throw error;
		},
	});
	let turns = 0;
	let running = true;
	const other = (async () => {
		for (; running; turns++) await setImmediate();
	})();
	const result = await estate.read();
	running = false;
	await other;
	expect(result).toMatchObject({ state: "current" });
	expect(turns).toBeGreaterThan(50);
});

it("refuses a store that cannot list its deployments", () => {
	const read = async function* () {};
	expect(() =>
		consoleAdminPages({
			operatorTenant: "yard-operators",
			deployments: { read },
			organizations: { read, readAll: read },
			report: () => {},
		}),
	).toThrow("cannot list the deployments");
});
