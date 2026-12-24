import { readFileSync } from "node:fs";
import { type HoboManifest, parseManifest } from "@hobo/bindles";
import { createCloudflareProvider } from "@hobo/cloud-cloudflare";
import {
	createRegistryFromProviders,
	deploy,
	deploymentStreamId,
	deploymentViewProjection,
	subjectErasureRequested,
} from "@hobo/control-plane";
import {
	createTenantKeyWrapper,
	createTenantLifecycle,
	createTenantRecoveryService,
	subjectErasureComplete,
	TENANT_LIFECYCLE_EVENTS,
	type TenantLifecycle,
	tenantErasureComplete,
	tenantLifecycleStream,
} from "@hobo/control-plane/tenant-lifecycle";
import type { EventEnvelope } from "@hobo/core";
import { parseJsonValue } from "@hobo/core/json";
import { createInMemoryActorHost } from "@hobo/data-cqrs";
import {
	createPostgresFleetEventStore,
	createPostgresTenantKeyStore,
	type PgPoolLike,
	type PostgresFleetMember,
} from "@hobo/data-eventstore-postgres";
import { continuityFleetPlan } from "@hobo/economics-backend-routing";
import { repoPath } from "@hobo/repo-root";
import { afterAll, describe, expect, it } from "vitest";
import {
	database,
	dropDatabases,
	poolOf,
	SERVER,
	sql,
} from "./support/postgres.js";

afterAll(dropDatabases);

const ALICE = { kind: "user", id: "user:alice@example.test" } as const;
const BACKUP_EVERY_MS = 60_000;

async function plaintextTables(member: PostgresFleetMember): Promise<string[]> {
	const tables = await sql(
		member.connectionString,
		`SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables
		WHERE schemaname NOT IN ('pg_catalog', 'information_schema')`,
	);
	const found: string[] = [];
	for (const { name } of tables) {
		const rows = await sql(
			member.connectionString,
			`SELECT 1 FROM ${name} t WHERE t::text LIKE '%alice%' LIMIT 1`,
		);
		if (rows.length > 0) found.push(String(name));
	}
	return found;
}

async function drain(
	store: TenantLifecycle["store"],
	streamId: string,
): Promise<EventEnvelope[]> {
	const events: EventEnvelope[] = [];
	for await (const event of store.read(streamId)) events.push(event);
	return events;
}

function helloBindle(): HoboManifest {
	return parseManifest(
		parseJsonValue(
			readFileSync(
				repoPath(
					import.meta.url,
					"packages/internal/core/control-plane/test/fixtures/hello-bindle.manifest.json",
				),
				"utf8",
			),
		),
	);
}

describe.skipIf(SERVER === "")("hosted tenant lifecycle on PostgreSQL", () => {
	it("keeps erased people and tenants erased through replay, backup restore and failover", {
		timeout: 90_000,
	}, async () => {
		const a = await database("a");
		const b = await database("b");
		const witness = await database("w");
		const vault = await database("keys");
		let nowMs = Date.parse("2026-12-01T00:00:00.000Z");
		const down = new Set<string>();
		const journal = await createPostgresFleetEventStore({
			members: [a, b],
			witnesses: [witness],
			plan: continuityFleetPlan({
				tier: "standard",
				onLoss: "restore",
				recoveryPointMs: 60 * 60_000,
				failoverAfterMs: 1_000,
				standbys: 1,
				migration: "on-failure",
				backupEveryMs: BACKUP_EVERY_MS,
				backupsKept: 8,
			}),
			decidedBy: "tenancy-test",
			leaseMs: 0,
			graceMs: 0,
			now: () => nowMs,
			sleep: async (ms) => {
				nowMs += ms;
			},
			pool: (member, schema): PgPoolLike => {
				const pool = poolOf(member, schema);
				return {
					async connect() {
						if (down.has(member.id))
							throw Object.assign(new Error("connect ECONNREFUSED"), {
								code: "ECONNREFUSED",
							});
						return pool.connect();
					},
					end: () => pool.end(),
				};
			},
		});
		const keyPool = poolOf(vault, "public");
		const open = () => {
			const lifecycle = createTenantLifecycle({
				journal,
				keys: createPostgresTenantKeyStore({
					pool: keyPool,
					schema: "hobo_tenant_keys",
				}),
				wrapper: createTenantKeyWrapper(new Uint8Array(32).fill(9)),
				operator: {
					tenant: "hobo-operator",
					actor: { kind: "system", id: "tenancy" },
				},
				clock: { now: () => new Date(nowMs).toISOString() },
			});
			return {
				lifecycle,
				service: createTenantRecoveryService({ journal, lifecycle }),
			};
		};
		const { lifecycle, service } = open();
		const { store } = lifecycle;
		const request = (tenant: string, name = "web") =>
			deploy(
				{
					store,
					actorHost: createInMemoryActorHost(),
					registry: createRegistryFromProviders([createCloudflareProvider()]),
				},
				{ deploymentId: `${name}-${tenant}`, bindle: helloBindle() },
				{ tenant, actor: ALICE },
			);
		const status = async (tenant: string, from = store) =>
			deploymentViewProjection.get(
				await deploymentViewProjection.rebuildFromZero(
					from,
					deploymentStreamId(`web-${tenant}`),
				),
				`web-${tenant}`,
			)?.status;
		try {
			await service.tick();
			for (const tenant of ["acme", "globex", "initech"])
				expect((await request(tenant)).status).toBe("planned");

			nowMs += BACKUP_EVERY_MS;
			expect((await service.tick()).journal.backup?.kind).toBe("taken");
			const [beforeErasure] = await service.backups();
			if (!beforeErasure) throw new Error("no backup was taken");
			for (const member of [a, b, witness, vault])
				expect(await plaintextTables(member)).toEqual([]);

			await store.append(
				"subject-requests:acme",
				[subjectErasureRequested({ subject: ALICE.id })],
				{
					expectedSeq: 0,
					tenant: "acme",
					actor: { kind: "system", id: "yard" },
				},
			);
			const { erasures } = await service.tick();
			if (!("subjects" in erasures)) throw new Error(erasures.unavailable);
			const [erased] = erasures.subjects;
			if (!erased) throw new Error("no erasure was processed");
			expect(subjectErasureComplete(erased)).toBe(true);

			await lifecycle.close("globex");
			await expect(request("globex", "api")).rejects.toMatchObject({
				code: "tenant-closed",
			});
			const lines: string[] = [];
			const { digest } = await lifecycle.export("globex", async (line) => {
				lines.push(line);
			});
			expect(lines.join("")).toContain(ALICE.id);
			const receipt = await lifecycle.erase({
				tenant: "globex",
				confirm: "globex",
				statement: `backup:${digest}`,
			});
			expect(tenantErasureComplete(receipt)).toBe(true);

			await service.restore({ into: "b", name: beforeErasure.name });
			down.add("a");
			nowMs += 5_000;
			const recovered = await service.tick();
			expect(journal.writer()).toBe("b");
			expect(recovered.reconciled?.recorded).toBeGreaterThan(0);

			const restarted = open().lifecycle.store;
			const people = async (tenant: string) =>
				(await drain(restarted, deploymentStreamId(`web-${tenant}`))).flatMap(
					({ actor }) => (actor.kind === "user" ? [actor.id] : []),
				);
			expect(new Set(await people("acme"))).toEqual(
				new Set([`subject:${erased.subject}`]),
			);
			expect(await status("acme", restarted)).toBe("planned");
			expect(new Set(await people("initech"))).toEqual(new Set([ALICE.id]));
			const globex = await drain(restarted, deploymentStreamId("web-globex"));
			expect(globex.length).toBeGreaterThan(0);
			for (const { type, data } of globex)
				expect({ type, data }).toEqual({
					type: TENANT_LIFECYCLE_EVENTS.EventErased,
					data: {},
				});
			expect(JSON.stringify(globex)).not.toContain(ALICE.id);
			await expect(request("globex", "api")).rejects.toMatchObject({
				code: "tenant-closed",
			});
			const receipts = await drain(restarted, tenantLifecycleStream("globex"));
			expect(receipts.map(({ type }) => type).sort()).toEqual([
				TENANT_LIFECYCLE_EVENTS.TenantClosed,
				TENANT_LIFECYCLE_EVENTS.TenantErased,
			]);
		} finally {
			await journal.end();
			await keyPool.end();
		}
	});
});
