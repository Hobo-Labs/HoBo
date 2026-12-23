import type { CueCheck } from "@hobo/core/cue";
import type { Pool, PoolClient } from "pg";
import {
	checkTenantQuotaClaimReference,
	checkTenantQuotaClaimRequest,
	checkTenantQuotaLimitChange,
	checkTenantQuotaReference,
	type ParsedTenantQuotaClaim,
	parseTenantQuotaClaim,
	parseTenantQuotaClosure,
	parseTenantQuotaLimit,
	parseTenantQuotaUsage,
} from "../_generated/cue/tenant_quota/parse.js";
import {
	type TenantQuotaAuthority,
	TenantQuotaDeniedError,
	TenantQuotaUnavailableError,
} from "./types.js";

const SCHEMA_STATEMENTS = [
	"CREATE TABLE IF NOT EXISTS hobo_tenant_quota_tenants (tenant_id text PRIMARY KEY, closed_at text)",
	"CREATE TABLE IF NOT EXISTS hobo_tenant_quota_limits (tenant_id text NOT NULL REFERENCES hobo_tenant_quota_tenants(tenant_id), kind text NOT NULL, max_units bigint NOT NULL, revision bigint NOT NULL, updated_at text NOT NULL, PRIMARY KEY (tenant_id, kind))",
	"CREATE TABLE IF NOT EXISTS hobo_tenant_quota_claims (tenant_id text NOT NULL, claim_key text NOT NULL, kind text NOT NULL, units bigint NOT NULL, claimed_at text NOT NULL, released_at text, PRIMARY KEY (tenant_id, claim_key), FOREIGN KEY (tenant_id, kind) REFERENCES hobo_tenant_quota_limits(tenant_id, kind))",
	"CREATE INDEX IF NOT EXISTS hobo_tenant_quota_held ON hobo_tenant_quota_claims (tenant_id, kind) INCLUDE (units) WHERE released_at IS NULL",
];

const SCHEMA_RELATIONS = [
	"hobo_tenant_quota_tenants",
	"hobo_tenant_quota_limits",
	"hobo_tenant_quota_claims",
	"hobo_tenant_quota_held",
];

interface ClaimRow {
	claim_key: string;
	kind: string;
	units: string;
	claimed_at: string;
	released_at: string | null;
}

interface LimitRow {
	max_units: string;
	revision: string;
}

interface UsageRow {
	closed_at: string | null;
	kind: string | null;
	max_units: string;
	revision: string;
	updated_at: string;
	used_units: string;
}

function accepted<Definition extends string, T>(
	check: CueCheck<Definition, T>,
) {
	if (check.ok) return check.value;
	throw new TenantQuotaDeniedError(
		"invalid",
		`invalid tenant quota input: ${check.violations
			.map((violation) => `${violation.path || "/"} ${violation.message}`)
			.join("; ")}`,
	);
}

function timeout(value: number): number {
	if (!Number.isSafeInteger(value) || value < 1 || value > 60000)
		throw new Error("tenant quota timeouts must be within 1..60000 ms");
	return value;
}

async function withDeadline<T>(
	pending: Promise<T>,
	milliseconds: number,
	message: string,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(message)), milliseconds);
	});
	try {
		return await Promise.race([pending, deadline]);
	} finally {
		clearTimeout(timer);
	}
}

function deferConnectionErrorToQuery(): void {}

function releaseClient(client: PoolClient, reusable: boolean): void {
	client.release(!reusable);
	if (reusable) client.off("error", deferConnectionErrorToQuery);
}

async function schemaExists(client: PoolClient): Promise<boolean> {
	const result = await client.query<{ present: boolean }>(
		"SELECT bool_and(to_regclass(name) IS NOT NULL) AS present FROM unnest($1::text[]) AS name",
		[SCHEMA_RELATIONS],
	);
	return result.rows[0]?.present === true;
}

export function createPostgresTenantQuotaAuthority(options: {
	readonly pool: Pool;
	readonly now?: () => string;
	readonly connectionTimeoutMs?: number;
	readonly lockTimeoutMs?: number;
	readonly statementTimeoutMs?: number;
	readonly transactionTimeoutMs?: number;
}): TenantQuotaAuthority {
	const { pool } = options;
	const now = options.now ?? (() => new Date().toISOString());
	const connectionTimeoutMs = timeout(options.connectionTimeoutMs ?? 5000);
	const lockTimeoutMs = timeout(options.lockTimeoutMs ?? 5000);
	const statementTimeoutMs = timeout(options.statementTimeoutMs ?? 15000);
	const transactionTimeoutMs = timeout(options.transactionTimeoutMs ?? 30000);

	const idleTransactionTimeoutMs = Math.min(
		lockTimeoutMs,
		transactionTimeoutMs,
	);

	async function acquire(): Promise<PoolClient> {
		let abandoned = false;
		const pending = pool.connect().then((client) => {
			client.on("error", deferConnectionErrorToQuery);
			if (abandoned) releaseClient(client, true);
			return client;
		});
		try {
			return await withDeadline(
				pending,
				connectionTimeoutMs,
				"tenant quota connection acquisition timed out",
			);
		} catch (error) {
			abandoned = true;
			throw error;
		}
	}

	async function committed<T>(
		client: PoolClient,
		operation: (client: PoolClient) => Promise<T>,
	): Promise<T> {
		await client.query("BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE");
		await client.query(
			"SELECT set_config('lock_timeout',$1,true),set_config('statement_timeout',$2,true),set_config('idle_in_transaction_session_timeout',$3,true)",
			[
				`${lockTimeoutMs}ms`,
				`${statementTimeoutMs}ms`,
				`${idleTransactionTimeoutMs}ms`,
			],
		);
		try {
			const result = await operation(client);
			await client.query("COMMIT");
			return result;
		} catch (error) {
			if (error instanceof TenantQuotaDeniedError)
				await client.query("ROLLBACK");
			throw error;
		}
	}

	async function transaction<T>(
		operation: (client: PoolClient) => Promise<T>,
	): Promise<T> {
		let client: PoolClient | undefined;
		let reusable = false;
		try {
			client = await acquire();
			const result = await withDeadline(
				committed(client, operation),
				transactionTimeoutMs,
				"tenant quota transaction timed out",
			);
			reusable = true;
			return result;
		} catch (error) {
			if (error instanceof TenantQuotaDeniedError) {
				reusable = true;
				throw error;
			}
			throw new TenantQuotaUnavailableError(
				error instanceof Error ? error : new Error(String(error)),
			);
		} finally {
			if (client) releaseClient(client, reusable);
		}
	}

	let initializing: Promise<void> | undefined;
	async function initialize(): Promise<void> {
		initializing ??= transaction(async (client) => {
			if (await schemaExists(client)) return;
			await client.query(
				"SELECT pg_advisory_xact_lock(hashtext('hobo-tenant-quota-schema-v1'))",
			);
			if (await schemaExists(client)) return;
			for (const statement of SCHEMA_STATEMENTS) await client.query(statement);
		});
		try {
			await initializing;
		} catch (error) {
			initializing = undefined;
			throw error;
		}
	}

	async function lockTenant(
		client: PoolClient,
		tenantId: string,
	): Promise<{ closed_at: string | null } | undefined> {
		const result = await client.query<{ closed_at: string | null }>(
			"SELECT closed_at FROM hobo_tenant_quota_tenants WHERE tenant_id=$1 FOR UPDATE",
			[tenantId],
		);
		return result.rows[0];
	}

	async function registerTenant(
		client: PoolClient,
		tenantId: string,
	): Promise<{ closed_at: string | null }> {
		await client.query(
			"INSERT INTO hobo_tenant_quota_tenants(tenant_id) VALUES($1) ON CONFLICT(tenant_id) DO NOTHING",
			[tenantId],
		);
		const tenant = await lockTenant(client, tenantId);
		if (!tenant) throw new Error("tenant quota row missing after insert");
		return tenant;
	}

	async function findLimit(
		client: PoolClient,
		tenantId: string,
		kind: string,
	): Promise<LimitRow | undefined> {
		const result = await client.query<LimitRow>(
			"SELECT max_units,revision FROM hobo_tenant_quota_limits WHERE tenant_id=$1 AND kind=$2",
			[tenantId, kind],
		);
		return result.rows[0];
	}

	async function findClaim(
		client: PoolClient,
		tenantId: string,
		claimKey: string,
	): Promise<ParsedTenantQuotaClaim | undefined> {
		const result = await client.query<ClaimRow>(
			"SELECT claim_key,kind,units,claimed_at,released_at FROM hobo_tenant_quota_claims WHERE tenant_id=$1 AND claim_key=$2",
			[tenantId, claimKey],
		);
		const row = result.rows[0];
		if (!row) return undefined;
		return parseTenantQuotaClaim({
			tenantId,
			claimKey: row.claim_key,
			kind: row.kind,
			units: Number(row.units),
			claimedAt: row.claimed_at,
			...(row.released_at === null
				? undefined
				: { releasedAt: row.released_at }),
		});
	}

	return {
		persistence: "durable-postgres",
		initialize,
		async setLimit(input) {
			const change = accepted(checkTenantQuotaLimitChange(input));
			await initialize();
			return transaction(async (client) => {
				const tenant = await registerTenant(client, change.tenantId);
				if (tenant.closed_at !== null)
					throw new TenantQuotaDeniedError(
						"tenant-closed",
						"tenant quota is closed",
					);
				const current = await findLimit(client, change.tenantId, change.kind);
				if (Number(current?.revision ?? 0) !== change.expectedRevision)
					throw new TenantQuotaDeniedError(
						"revision-conflict",
						"tenant quota limit changed since it was read",
					);
				const limit = parseTenantQuotaLimit({
					tenantId: change.tenantId,
					kind: change.kind,
					maxUnits: change.maxUnits,
					revision: change.expectedRevision + 1,
					updatedAt: now(),
				});
				await client.query(
					"INSERT INTO hobo_tenant_quota_limits(tenant_id,kind,max_units,revision,updated_at) VALUES($1,$2,$3,$4,$5) ON CONFLICT(tenant_id,kind) DO UPDATE SET max_units=EXCLUDED.max_units,revision=EXCLUDED.revision,updated_at=EXCLUDED.updated_at",
					[
						limit.tenantId,
						limit.kind,
						limit.maxUnits,
						limit.revision,
						limit.updatedAt,
					],
				);
				return limit;
			});
		},
		async claim(input) {
			const request = accepted(checkTenantQuotaClaimRequest(input));
			await initialize();
			return transaction(async (client) => {
				const tenant = await lockTenant(client, request.tenantId);
				if (!tenant)
					throw new TenantQuotaDeniedError(
						"no-limit",
						"tenant has no quota for this resource kind",
					);
				if (tenant.closed_at !== null)
					throw new TenantQuotaDeniedError(
						"tenant-closed",
						"tenant quota is closed",
					);
				const previous = await findClaim(
					client,
					request.tenantId,
					request.claimKey,
				);
				if (previous) {
					if (
						previous.kind !== request.kind ||
						previous.units !== request.units
					)
						throw new TenantQuotaDeniedError(
							"conflict",
							"tenant quota key belongs to a different claim",
						);
					if (previous.releasedAt !== undefined)
						throw new TenantQuotaDeniedError(
							"claim-released",
							"tenant quota key was released and cannot be reused",
						);
					return Object.freeze({ kind: "existing" as const, claim: previous });
				}
				const limit = await findLimit(client, request.tenantId, request.kind);
				if (!limit)
					throw new TenantQuotaDeniedError(
						"no-limit",
						"tenant has no quota for this resource kind",
					);
				const held = await client.query<{ used_units: string }>(
					"SELECT COALESCE(SUM(units),0) AS used_units FROM hobo_tenant_quota_claims WHERE tenant_id=$1 AND kind=$2 AND released_at IS NULL",
					[request.tenantId, request.kind],
				);
				const available =
					Number(limit.max_units) - Number(held.rows[0]?.used_units);
				if (!Number.isSafeInteger(available))
					throw new Error("stored tenant quota usage is invalid");
				if (request.units > available)
					throw new TenantQuotaDeniedError(
						"limit-reached",
						"tenant quota limit reached for this resource kind",
					);
				const claim = parseTenantQuotaClaim({ ...request, claimedAt: now() });
				await client.query(
					"INSERT INTO hobo_tenant_quota_claims(tenant_id,claim_key,kind,units,claimed_at) VALUES($1,$2,$3,$4,$5)",
					[
						claim.tenantId,
						claim.claimKey,
						claim.kind,
						claim.units,
						claim.claimedAt,
					],
				);
				return Object.freeze({ kind: "claimed" as const, claim });
			});
		},
		async release(input) {
			const reference = accepted(checkTenantQuotaClaimReference(input));
			await initialize();
			return transaction(async (client) => {
				const tenant = await lockTenant(client, reference.tenantId);
				const previous = tenant
					? await findClaim(client, reference.tenantId, reference.claimKey)
					: undefined;
				if (!previous)
					throw new TenantQuotaDeniedError(
						"claim-unknown",
						"tenant holds no quota claim with this key",
					);
				if (previous.releasedAt !== undefined)
					return Object.freeze({ kind: "existing" as const, claim: previous });
				const claim = parseTenantQuotaClaim({ ...previous, releasedAt: now() });
				await client.query(
					"UPDATE hobo_tenant_quota_claims SET released_at=$3 WHERE tenant_id=$1 AND claim_key=$2",
					[claim.tenantId, claim.claimKey, claim.releasedAt],
				);
				return Object.freeze({ kind: "released" as const, claim });
			});
		},
		async readUsage(input) {
			const { tenantId } = accepted(
				checkTenantQuotaReference({ tenantId: input }),
			);
			await initialize();
			return transaction(async (client) => {
				const { rows } = await client.query<UsageRow>(
					'SELECT t.closed_at,l.kind,l.max_units,l.revision,l.updated_at,(SELECT COALESCE(SUM(c.units),0) FROM hobo_tenant_quota_claims c WHERE c.tenant_id=l.tenant_id AND c.kind=l.kind AND c.released_at IS NULL) AS used_units FROM hobo_tenant_quota_tenants t LEFT JOIN hobo_tenant_quota_limits l ON l.tenant_id=t.tenant_id WHERE t.tenant_id=$1 ORDER BY l.kind COLLATE "C"',
					[tenantId],
				);
				const first = rows[0];
				if (!first) return undefined;
				return parseTenantQuotaUsage({
					tenantId,
					...(first.closed_at === null
						? undefined
						: { closedAt: first.closed_at }),
					resources: rows
						.filter((row) => row.kind !== null)
						.map((row) => ({
							kind: row.kind,
							maxUnits: Number(row.max_units),
							usedUnits: Number(row.used_units),
							revision: Number(row.revision),
							updatedAt: row.updated_at,
						})),
				});
			});
		},
		async closeTenant(input) {
			const { tenantId } = accepted(
				checkTenantQuotaReference({ tenantId: input }),
			);
			await initialize();
			return transaction(async (client) => {
				const tenant = await registerTenant(client, tenantId);
				const closure = parseTenantQuotaClosure({
					tenantId,
					closedAt: tenant.closed_at ?? now(),
				});
				if (tenant.closed_at !== null)
					return Object.freeze({ kind: "existing" as const, closure });
				await client.query(
					"UPDATE hobo_tenant_quota_tenants SET closed_at=$2 WHERE tenant_id=$1",
					[tenantId, closure.closedAt],
				);
				return Object.freeze({ kind: "closed" as const, closure });
			});
		},
	};
}
