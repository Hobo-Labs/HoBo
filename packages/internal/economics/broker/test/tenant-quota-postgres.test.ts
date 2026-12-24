import { randomUUID } from "node:crypto";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { Client, Pool } from "pg";
import { afterEach, describe, expect, it } from "vitest";
import {
	createPostgresTenantQuotaAuthority,
	type TenantQuotaAuthority,
} from "../src/tenant-quota/index.js";

const NOW = "2026-12-23T12:00:00.000Z";
const URL = process.env.HOBO_TEST_POSTGRES_URL;
const pools: Pool[] = [];
const proxies: Array<() => void> = [];

afterEach(async () => {
	await Promise.all(pools.splice(0).map((pool) => pool.end()));
	for (const close of proxies.splice(0)) close();
});

function openPool(connectionString = URL): Pool {
	const pool = new Pool({ connectionString, max: 4 });
	pools.push(pool);
	return pool;
}

function openAuthority(now = NOW): TenantQuotaAuthority {
	return createPostgresTenantQuotaAuthority({
		pool: openPool(),
		now: () => now,
	});
}

async function openInterceptedPool(
	statement: string,
	intercept: (connection: { drop(): void; resume(): void }) => void,
): Promise<Pool> {
	const target = new globalThis.URL(URL ?? "");
	const { host, port: serverPort } = new Client({ connectionString: URL });
	const server = host.startsWith("/")
		? { path: join(host, `.s.PGSQL.${serverPort}`) }
		: { host, port: serverPort };
	const sockets: Socket[] = [];
	const proxy = createServer((client) => {
		const upstream = connect(server);
		sockets.push(client, upstream);
		let intercepted = false;
		const drop = () => {
			client.destroy();
			upstream.destroy();
		};
		for (const socket of [client, upstream]) {
			socket.on("error", () => undefined);
			socket.on("close", () => {
				if (!intercepted) drop();
			});
		}
		upstream.pipe(client);
		client.on("data", (data) => {
			if (!data.includes(statement)) {
				upstream.write(data);
				return;
			}
			intercepted = true;
			client.pause();
			intercept({
				drop,
				resume() {
					intercepted = false;
					upstream.write(data);
					client.resume();
				},
			});
		});
	});
	await new Promise<void>((resolve) =>
		proxy.listen(0, "127.0.0.1", () => resolve()),
	);
	proxies.push(() => {
		for (const socket of sockets) socket.destroy();
		proxy.close();
	});
	const { port } = proxy.address() as AddressInfo;
	target.hostname = "127.0.0.1";
	target.port = String(port);
	target.searchParams.delete("host");
	const pool = openPool(target.href);
	pool.on("error", () => undefined);
	return pool;
}

function deployments(tenantId: string, claimKey: string, units = 1) {
	return { tenantId, claimKey, kind: "deployments" as const, units };
}

function limit(tenantId: string, maxUnits: number, expectedRevision = 0) {
	return {
		tenantId,
		kind: "deployments" as const,
		maxUnits,
		expectedRevision,
	};
}

async function openConnectedAuthorities() {
	const authorities = [openAuthority(), openAuthority()] as const;
	await Promise.all(
		authorities.flatMap((authority) =>
			Array.from({ length: 4 }, () => authority.readUsage("warm-up")),
		),
	);
	return authorities;
}

async function usedDeployments(
	authority: TenantQuotaAuthority,
	tenantId: string,
) {
	const usage = await authority.readUsage(tenantId);
	return usage?.resources.find((entry) => entry.kind === "deployments")
		?.usedUnits;
}

describe.skipIf(!URL)("tenant quotas on PostgreSQL", () => {
	it("stops racing claims from independent pools exactly at the limit", async () => {
		const tenantId = randomUUID();
		const authorities = await openConnectedAuthorities();
		await authorities[0].setLimit(limit(tenantId, 11));
		const results = await Promise.allSettled(
			Array.from({ length: 6 }, (_, index) =>
				authorities.map((authority, pool) =>
					authority.claim(deployments(tenantId, `${pool}:${index}`, 2)),
				),
			).flat(),
		);
		expect(
			results.filter((result) => result.status === "fulfilled"),
		).toHaveLength(5);
		for (const result of results)
			if (result.status === "rejected")
				expect(result.reason).toMatchObject({ code: "limit-reached" });
		expect(await usedDeployments(openAuthority(), tenantId)).toBe(10);
	});

	it("replays claims and releases idempotently after a restart", async () => {
		const tenantId = randomUUID();
		const before = openAuthority();
		await before.setLimit(limit(tenantId, 3));
		const claimed = await before.claim(deployments(tenantId, "app", 3));
		expect(claimed).toMatchObject({ kind: "claimed" });

		const after = openAuthority("2026-12-24T12:00:00.000Z");
		expect(await after.claim(deployments(tenantId, "app", 3))).toEqual({
			kind: "existing",
			claim: claimed.claim,
		});
		expect(await usedDeployments(after, tenantId)).toBe(3);
		await expect(
			after.claim(deployments(tenantId, "app", 2)),
		).rejects.toMatchObject({ code: "conflict" });

		const released = await after.release({ tenantId, claimKey: "app" });
		expect(released).toMatchObject({ kind: "released" });
		const reopened = openAuthority("2026-12-25T12:00:00.000Z");
		expect(await reopened.release({ tenantId, claimKey: "app" })).toEqual({
			kind: "existing",
			claim: released.claim,
		});
		await expect(
			reopened.claim(deployments(tenantId, "app", 3)),
		).rejects.toMatchObject({ code: "claim-released" });
		expect(await usedDeployments(reopened, tenantId)).toBe(0);
	});

	it("isolates tenants and denies tenants or kinds without a limit", async () => {
		const [first, second, unknown] = [randomUUID(), randomUUID(), randomUUID()];
		const authority = openAuthority();
		await authority.setLimit(limit(first, 1));
		await authority.setLimit(limit(second, 1));
		await authority.claim(deployments(first, "app"));

		await expect(
			authority.release({ tenantId: second, claimKey: "app" }),
		).rejects.toMatchObject({ code: "claim-unknown" });
		expect(await usedDeployments(authority, second)).toBe(0);
		expect(await authority.claim(deployments(second, "app"))).toMatchObject({
			kind: "claimed",
		});
		await authority.release({ tenantId: second, claimKey: "app" });
		expect(await usedDeployments(authority, first)).toBe(1);

		await expect(
			authority.claim(deployments(unknown, "app")),
		).rejects.toMatchObject({ code: "no-limit" });
		expect(await authority.readUsage(unknown)).toBeUndefined();
		await expect(
			authority.claim({ ...deployments(first, "db"), kind: "databases" }),
		).rejects.toMatchObject({ code: "no-limit" });
	});

	it("refuses stale limit changes and holds claims above a lowered limit", async () => {
		const tenantId = randomUUID();
		const authorities = await openConnectedAuthorities();
		const [authority] = authorities;
		await authority.setLimit(limit(tenantId, 3));
		await authority.claim(deployments(tenantId, "a", 2));
		await authority.claim(deployments(tenantId, "b"));

		const changes = await Promise.allSettled(
			authorities.map((operator) => operator.setLimit(limit(tenantId, 1, 1))),
		);
		expect(changes.map((change) => change.status).sort()).toEqual([
			"fulfilled",
			"rejected",
		]);
		expect(
			changes.find((change) => change.status === "rejected")?.reason,
		).toMatchObject({ code: "revision-conflict" });
		expect((await authority.readUsage(tenantId))?.resources).toEqual([
			{
				kind: "deployments",
				maxUnits: 1,
				usedUnits: 3,
				revision: 2,
				updatedAt: NOW,
			},
		]);

		await authority.release({ tenantId, claimKey: "a" });
		await expect(
			authority.claim(deployments(tenantId, "c")),
		).rejects.toMatchObject({ code: "limit-reached" });
		await authority.release({ tenantId, claimKey: "b" });
		expect(await authority.claim(deployments(tenantId, "c"))).toMatchObject({
			kind: "claimed",
		});
	});

	it("refuses every claim and limit on a closed tenant but permits releases", async () => {
		const tenantId = randomUUID();
		const authority = openAuthority();
		await authority.setLimit(limit(tenantId, 5));
		await authority.claim(deployments(tenantId, "held"));
		const closed = await authority.closeTenant(tenantId);
		expect(closed.kind).toBe("closed");

		const reopened = openAuthority("2026-12-24T12:00:00.000Z");
		expect(await reopened.closeTenant(tenantId)).toEqual({
			kind: "existing",
			closure: closed.closure,
		});
		const refused = await Promise.allSettled([
			reopened.claim(deployments(tenantId, "new")),
			reopened.claim(deployments(tenantId, "held")),
			reopened.setLimit(limit(tenantId, 9, 1)),
		]);
		for (const result of refused)
			expect(result).toMatchObject({
				status: "rejected",
				reason: { code: "tenant-closed" },
			});
		expect(
			await reopened.release({ tenantId, claimKey: "held" }),
		).toMatchObject({ kind: "released" });
		expect(await reopened.readUsage(tenantId)).toMatchObject({
			closedAt: NOW,
			resources: [{ usedUnits: 0 }],
		});
	});

	it("denies claims that race the tenant's first limit", async () => {
		const tenantId = randomUUID();
		const operator = openAuthority();
		await operator.initialize();
		const waiting: Array<() => void> = [];
		const bothWaiting = Promise.withResolvers<void>();
		const racing = createPostgresTenantQuotaAuthority({
			pool: await openInterceptedPool("AND claim_key=$2", ({ resume }) => {
				waiting.push(resume);
				if (waiting.length === 2) bothWaiting.resolve();
			}),
			now: () => NOW,
		});
		const claims = Promise.allSettled([
			racing.claim(deployments(tenantId, "a")),
			racing.claim(deployments(tenantId, "b")),
		]);
		await Promise.race([bothWaiting.promise, claims]);
		await operator.setLimit(limit(tenantId, 1));
		for (const resume of waiting) resume();
		for (const result of await claims)
			expect(result).toMatchObject({
				status: "rejected",
				reason: { code: "no-limit" },
			});
		expect(await usedDeployments(operator, tenantId)).toBe(0);
	});

	it("survives a dropped connection and accepts the retried claim", async () => {
		const tenantId = randomUUID();
		await openAuthority().setLimit(limit(tenantId, 1));
		let drops = 0;
		const authority = createPostgresTenantQuotaAuthority({
			pool: await openInterceptedPool("SUM(units)", ({ drop, resume }) => {
				drops += 1;
				if (drops === 1) drop();
				else resume();
			}),
			now: () => NOW,
		});
		await expect(
			authority.claim(deployments(tenantId, "app")),
		).rejects.toMatchObject({ code: "unavailable" });
		expect(await authority.claim(deployments(tenantId, "app"))).toMatchObject({
			kind: "claimed",
		});
	});

	it("starts another authority without waiting for an open claim", async () => {
		const [busy, other] = [randomUUID(), randomUUID()];
		const operator = openAuthority();
		await operator.setLimit(limit(busy, 1));
		await operator.setLimit(limit(other, 1));
		const writer = await openPool().connect();
		try {
			await writer.query("BEGIN");
			await writer.query(
				"INSERT INTO hobo_tenant_quota_claims(tenant_id,claim_key,kind,units,claimed_at) VALUES($1,'open','deployments',1,$2)",
				[busy, NOW],
			);
			const starting = createPostgresTenantQuotaAuthority({
				pool: openPool(),
				now: () => NOW,
				lockTimeoutMs: 500,
			});
			expect(await starting.claim(deployments(other, "app"))).toMatchObject({
				kind: "claimed",
			});
		} finally {
			await writer.query("ROLLBACK");
			writer.release();
		}
	});

	it("serves a role that cannot create tables", async () => {
		const tenantId = randomUUID();
		const role = `quota_${tenantId.replaceAll("-", "")}`;
		await openAuthority().setLimit(limit(tenantId, 1));
		const admin = openPool();
		await admin.query(`CREATE ROLE ${role}`);
		try {
			await admin.query(
				`GRANT SELECT,INSERT,UPDATE ON hobo_tenant_quota_tenants,hobo_tenant_quota_limits,hobo_tenant_quota_claims TO ${role}`,
			);
			const restricted = new Pool({
				connectionString: URL,
				options: `-c role=${role}`,
			});
			pools.push(restricted);
			const authority = createPostgresTenantQuotaAuthority({
				pool: restricted,
				now: () => NOW,
			});
			expect(
				(await restricted.query("SELECT current_user AS role")).rows,
			).toEqual([{ role }]);
			await authority.claim(deployments(tenantId, "app"));
			await authority.release({ tenantId, claimKey: "app" });
			expect((await authority.closeTenant(tenantId)).kind).toBe("closed");
		} finally {
			await admin.query(`DROP OWNED BY ${role}`);
			await admin.query(`DROP ROLE ${role}`);
		}
	});

	it("frees the tenant when a host freezes while holding its lock", async () => {
		const tenantId = randomUUID();
		const healthy = createPostgresTenantQuotaAuthority({
			pool: openPool(),
			now: () => NOW,
			lockTimeoutMs: 2000,
		});
		await healthy.setLimit(limit(tenantId, 1));
		const frozen = createPostgresTenantQuotaAuthority({
			pool: await openInterceptedPool("SUM(units)", () => undefined),
			now: () => NOW,
			transactionTimeoutMs: 250,
		});
		await expect(
			frozen.claim(deployments(tenantId, "frozen")),
		).rejects.toMatchObject({ code: "unavailable" });
		expect(await healthy.claim(deployments(tenantId, "app"))).toMatchObject({
			kind: "claimed",
		});
	});

	it("grants nothing when the database stalls past the deadline", async () => {
		const tenantId = randomUUID();
		const authority = openAuthority();
		await authority.setLimit(limit(tenantId, 1));
		const stalled = createPostgresTenantQuotaAuthority({
			pool: openPool(),
			now: () => NOW,
			transactionTimeoutMs: 250,
		});
		await stalled.initialize();
		const blocker = await openPool().connect();
		try {
			await blocker.query("BEGIN");
			await blocker.query(
				"SELECT 1 FROM hobo_tenant_quota_tenants WHERE tenant_id=$1 FOR UPDATE",
				[tenantId],
			);
			await expect(
				stalled.claim(deployments(tenantId, "app")),
			).rejects.toMatchObject({ code: "unavailable" });
		} finally {
			await blocker.query("ROLLBACK");
			blocker.release();
		}
		expect(await usedDeployments(authority, tenantId)).toBe(0);
	});
});

describe("tenant quota admission without a store", () => {
	it("refuses malformed input before connecting and fails closed when unreachable", async () => {
		const authority = createPostgresTenantQuotaAuthority({
			pool: openPool("postgres://postgres@127.0.0.1:1/postgres"),
		});
		await expect(
			authority.claim(deployments("tenant", "app", 0)),
		).rejects.toMatchObject({ code: "invalid" });
		await expect(
			authority.claim(deployments("tenant", "app")),
		).rejects.toMatchObject({ code: "unavailable" });
	});
});
