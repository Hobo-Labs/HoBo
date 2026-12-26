import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type CiPlanSettlement,
	createCiPlanClient,
} from "@hobo/ci-core/plan-endpoint";
import { createBoundedFetchTransport, parseTenantId } from "@hobo/core";
import {
	BILLABLE_USAGE,
	createPostgresTenantBilling,
	type PlanMeter,
} from "@hobo/economics-billing";
import { Pool } from "pg";
import { afterEach, describe, expect, it } from "vitest";
import type { HostingHost } from "../src/_generated/cue/hobo/types.js";
import { type HostingHostInput, serveHosting } from "../src/hosting-host.js";
import { fetchTrusting, selfSignedLoopback } from "./support/https-fixture.js";

const connectionString = process.env.HOBO_TEST_POSTGRES_URL;
const TOKEN = "synthetic-plan-token-0123456789abcdef";
const PORT = 18_792;
const ORIGIN = `https://127.0.0.1:${PORT}`;
const NOW = "2026-10-30T12:00:00Z";
const pems = await selfSignedLoopback();

const pools: Pool[] = [];
afterEach(async () => {
	await Promise.all(pools.splice(0).map((pool) => pool.end()));
});

function storeWith(entries: Record<string, string> = {}) {
	const stored = new Map(
		Object.entries({
			HOBO_HOSTING_HOST: JSON.stringify({
				v: 1,
				tenant: "operator",
				origin: ORIGIN,
				storage: [],
			}),
			HOBO_HOSTING_PLAN_TOKEN: TOKEN,
			HOBO_HOSTING_TLS_KEY: pems.private,
			HOBO_HOSTING_TLS_CERT: pems.cert,
			HOBO_BILLING_DATABASE_URL:
				connectionString ?? "postgres://postgres@127.0.0.1:1/absent",
			...entries,
		}),
	);
	return async (entry: string) => stored.get(entry);
}

async function start(
	readSecret: HostingHostInput["readSecret"],
	nowMs: () => number = Date.now,
) {
	const hoboHome = await mkdtemp(join(tmpdir(), "hosting-host-"));
	const lines: string[] = [];
	const removeHome = () => rm(hoboHome, { recursive: true, force: true });
	try {
		const server = await serveHosting({
			cwd: hoboHome,
			env: {},
			hoboHome,
			host: "127.0.0.1",
			port: PORT,
			log: (line) => lines.push(line),
			...(readSecret ? { readSecret } : undefined),
			nowMs,
		});
		return {
			...server,
			lines,
			async [Symbol.asyncDispose]() {
				await server.close();
				await removeHome();
			},
		};
	} catch (error) {
		await removeHome();
		throw error;
	}
}

const priced = (
	usage: Pick<PlanMeter, "eventType" | "unit">,
	category: string,
	unitPriceMinor: string,
	limitQuantity?: string,
): PlanMeter => ({
	...usage,
	category,
	includedQuantity: "0",
	unitPriceMinor,
	...(limitQuantity === undefined ? undefined : { limitQuantity }),
});

it.skipIf(!connectionString)(
	"puts the CI compute, egress and storage it measured on one invoice",
	async () => {
		const pool = new Pool({ connectionString, max: 2 });
		pools.push(pool);
		let now = NOW;
		const billing = createPostgresTenantBilling({ pool, now: () => now });
		const tenantId = parseTenantId(`tenant-${randomUUID()}`);
		const planId = `fixture-${randomUUID()}`;
		await billing.publishPlan({
			planId,
			revision: 1,
			currency: "USD",
			baseFeeMinor: 0,
			discountBasisPoints: 0,
			platformFeeBasisPoints: 0,
			meters: [
				priced(BILLABLE_USAGE.compute, "CI compute", "1", "400"),
				priced(BILLABLE_USAGE.egress, "CI egress", "100"),
				priced(BILLABLE_USAGE.storage, "Storage", "10000000"),
			],
		});
		await billing.subscribe({
			tenantId,
			planId,
			planRevision: 1,
			effectivePeriod: "2026-10",
		});
		const readSecret = storeWith({
			HOBO_HOSTING_HOST: JSON.stringify({
				v: 1,
				tenant: "operator",
				origin: ORIGIN,
				storage: [
					{ tenantId, resource: "db-1", databaseUrlEntry: "TENANT_DATABASE" },
					{ tenantId, resource: "db-2", databaseUrlEntry: "LOST_DATABASE" },
				],
			}),
			TENANT_DATABASE: connectionString ?? "",
			LOST_DATABASE: "postgres://postgres@127.0.0.1:1/absent",
		});
		const fetchImpl = fetchTrusting(pems.cert);
		const client = createCiPlanClient({
			origin: ORIGIN,
			token: TOKEN,
			http: createBoundedFetchTransport({ fetchImpl }),
			nowMs: () => 0,
		});
		const admit = (id: string) =>
			client.admission.admit({
				tenantId,
				admissionKey: `ci:${id}`,
				at: NOW,
				usage: [
					{ ...BILLABLE_USAGE.compute, quantity: 300 },
					{ ...BILLABLE_USAGE.egress, quantity: 1 },
				],
			});
		const settlement: CiPlanSettlement = {
			tenantId,
			admissionKey: "ci:lease-1",
			run: "lease-1",
			resource: "offer-1",
			completedAt: "2026-10-30T12:03:00Z",
			computeSeconds: 180,
			egressGb: 0.5,
		};
		{
			await using host = await start(readSecret, () => Date.parse(now));
			expect((await fetchImpl(`${ORIGIN}/readyz`)).status).toBe(200);
			expect(await admit("lease-1")).toMatchObject({ verdict: "allow" });
			expect(await admit("lease-2")).toMatchObject({
				verdict: "deny",
				code: "plan.limit-exceeded",
			});
			await expect.poll(() => host.lines.join()).toContain("db-2 failed");
			expect(host.lines.join()).not.toContain("postgres://");
		}
		await expect(client.settle(settlement)).rejects.toMatchObject({
			code: "plan-unavailable",
		});
		{
			await using _host = await start(readSecret, () => Date.parse(now));
			await client.settle(settlement);
			await client.settle(settlement);
		}
		now = "2026-11-01T00:00:00Z";
		const { lines } = await billing.closePeriod({
			tenantId,
			periodId: "2026-10",
		});
		const quantities = Object.fromEntries(
			lines.map(({ category, quantity }) => [category, quantity]),
		);
		expect(quantities).toMatchObject({
			"CI compute": "180",
			"CI egress": "0.5",
		});
		const { rows } = await pool.query<{ bytes: string }>(
			"SELECT pg_database_size(current_database())::text AS bytes",
		);
		const hours = Number(quantities.Storage) * 744 * 1e9;
		expect(hours / Number(rows[0]?.bytes)).toBeCloseTo(1, 1);
	},
);

it.skipIf(!connectionString)(
	"answers only for its own name and refuses deployments it has no quotes for",
	async () => {
		await using host = await start(storeWith());
		const fetchImpl = fetchTrusting(pems.cert);
		const statuses = await Promise.all(
			[
				fetchImpl(`${ORIGIN}/healthz`),
				fetchImpl(`${ORIGIN}/v1/ci/plan/release`, {
					method: "POST",
					headers: { host: "other.example" },
				}),
				fetchImpl(`${ORIGIN}/v1/ci/plan/release`, { method: "POST" }),
				fetchImpl(`${ORIGIN}/v1/ci/plan/release`, {
					method: "POST",
					body: "x".repeat(20_000),
				}),
				fetchImpl(`${ORIGIN}/other`),
			].map(async (answer) => (await answer).status),
		);
		expect(statuses).toEqual([200, 421, 401, 413, 404]);
		await expect(
			host.runtime.hostingBudgetAuthority?.resolve?.({
				budgetId: "hosting",
				tenantId: "operator",
				bindle: { schemaVersion: "hobo/v1", name: "app" } as never,
				objective: "min-cost",
			}),
		).rejects.toThrow("no approved deployment templates");
	},
);

describe("a host that cannot be trusted or metered", () => {
	const settings = (change: Partial<HostingHost>) =>
		JSON.stringify({
			v: 1,
			tenant: "operator",
			origin: ORIGIN,
			storage: [],
			...change,
		});
	const database = {
		tenantId: "acme",
		resource: "db-1",
		databaseUrlEntry: "DB",
	};
	it.each<[string, Record<string, string>, string]>([
		[
			"no plan token",
			{ HOBO_HOSTING_PLAN_TOKEN: "" },
			"HOBO_HOSTING_PLAN_TOKEN",
		],
		["settings that are not JSON", { HOBO_HOSTING_HOST: "{" }, "not a JSON"],
		[
			"an origin with a path",
			{ HOBO_HOSTING_HOST: settings({ origin: `${ORIGIN}/ci` }) },
			"not a hosted host record",
		],
		[
			"one storage resource twice",
			{
				HOBO_HOSTING_HOST: settings({ storage: [database, database] }),
				DB: "postgres://db.example.test/app",
			},
			"twice",
		],
		[
			"a certificate for another name",
			{
				HOBO_HOSTING_HOST: settings({ origin: "https://plans.example.test" }),
			},
			"not a current certificate",
		],
		[
			"a billing database that does not answer",
			{ HOBO_BILLING_DATABASE_URL: "postgres://postgres@127.0.0.1:1/absent" },
			"billing database did not answer",
		],
	])("does not start with %s", async (_case, entries, reason) => {
		await expect(start(storeWith(entries))).rejects.toMatchObject({
			code: "hosting-host-refused",
			message: expect.stringContaining(reason),
		});
	});
});
