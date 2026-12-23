import { StoragePostgresError, translatePgError } from "./errors.js";
import { parseSchemaName, quoteSchema } from "./identifiers.js";
import { migrateSchema } from "./migrate.js";
import { TENANT_KEY_MIGRATIONS } from "./migrations/tenant-keys.js";
import {
	optionalText,
	type PgClientLike,
	type PgParam,
	type PgPoolLike,
	type PgRow,
	text,
} from "./pg.js";

export type PostgresTenantKeyScope = Readonly<{
	tenant: string;
	subject?: string;
}>;

export type PostgresTenantKeyMaterial = Readonly<{
	keyId: string;
	wrapped: string;
}>;

export type PostgresTenantKeyTombstone = PostgresTenantKeyScope &
	Readonly<{ statement: string; shreddedAt: string }>;

export type PostgresTenantKeyRecord =
	| (Readonly<{ state: "live" }> & PostgresTenantKeyMaterial)
	| Readonly<{ state: "shredded"; tombstone: PostgresTenantKeyTombstone }>;

export type PostgresTenantClosure = Readonly<{
	tenant: string;
	closedAt: string;
}>;

export interface PostgresTenantKeyStore {
	ready(): Promise<void>;
	closure(tenant: string): Promise<PostgresTenantClosure | undefined>;
	close(closure: PostgresTenantClosure): Promise<PostgresTenantClosure>;
	closures(): AsyncIterable<PostgresTenantClosure>;
	find(
		scope: PostgresTenantKeyScope,
	): Promise<PostgresTenantKeyRecord | undefined>;
	mint(
		scope: PostgresTenantKeyScope,
		material: PostgresTenantKeyMaterial,
	): Promise<PostgresTenantKeyRecord>;
	shred(
		tombstone: PostgresTenantKeyTombstone,
	): Promise<PostgresTenantKeyTombstone>;
	tombstones(): AsyncIterable<PostgresTenantKeyTombstone>;
}

export type PostgresTenantKeyStoreOptions = Readonly<{
	pool: PgPoolLike;
	schema: string;
	now?: () => string;
}>;

const MIN_SERVER_MAJOR = 16;
const PAGE = 500;
const WHOLE_TENANT = "";

function tombstoneFrom(row: PgRow): PostgresTenantKeyTombstone {
	const subject = text(row, "subject");
	return Object.freeze({
		tenant: text(row, "tenant"),
		...(subject === WHOLE_TENANT ? undefined : { subject }),
		statement: text(row, "statement"),
		shreddedAt: text(row, "shredded_at"),
	});
}

function subjectColumn(scope: PostgresTenantKeyScope): string {
	if (scope.tenant.length === 0 || scope.subject === WHOLE_TENANT)
		throw new StoragePostgresError(
			"invalid-input",
			"a tenant key needs a tenant and, when given, a subject",
		);
	return scope.subject ?? WHOLE_TENANT;
}

export function createPostgresTenantKeyStore(
	options: PostgresTenantKeyStoreOptions,
): PostgresTenantKeyStore {
	const schema = parseSchemaName(options.schema);
	const s = quoteSchema(schema);
	const now = options.now ?? (() => new Date().toISOString());
	let migrated: Promise<void> | undefined;

	async function connected<T>(
		run: (client: PgClientLike) => Promise<T>,
	): Promise<T> {
		const client = await options.pool.connect().catch((cause) => {
			throw translatePgError(cause);
		});
		let failed: Error | undefined;
		try {
			return await run(client);
		} catch (cause) {
			failed = translatePgError(
				cause instanceof Error ? cause : new Error(String(cause)),
			);
			throw failed;
		} finally {
			client.release(failed);
		}
	}

	function ready(): Promise<void> {
		migrated ??= connected(async (client) => {
			await migrateSchema(client, {
				schema,
				minServerMajorVersion: MIN_SERVER_MAJOR,
				now: now(),
				migrations: TENANT_KEY_MIGRATIONS,
			});
		});
		migrated.catch(() => {
			migrated = undefined;
		});
		return migrated;
	}

	async function rows(
		sql: string,
		values: readonly PgParam[],
	): Promise<readonly PgRow[]> {
		await ready();
		return connected(async (client) => (await client.query(sql, values)).rows);
	}

	async function locked<T>(
		tenant: string,
		run: (client: PgClientLike) => Promise<T>,
	): Promise<T> {
		await ready();
		return connected(async (client) => {
			await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
			try {
				await client.query(
					"SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
					[`hobo.tenant-keys:${schema}:${tenant}`],
				);
				const result = await run(client);
				await client.query("COMMIT");
				return result;
			} catch (error) {
				await client.query("ROLLBACK").catch(() => undefined);
				throw error;
			}
		});
	}

	const FIND = `SELECT 'shredded' AS state, tenant, subject, statement, shredded_at,
			NULL AS key_id, NULL AS wrapped
		FROM ${s}.tombstones WHERE tenant = $1 AND subject IN ('', $2)
		UNION ALL
		SELECT 'live', tenant, subject, NULL, NULL, key_id, wrapped
		FROM ${s}.keys WHERE tenant = $1 AND subject = $2
		ORDER BY state DESC, subject LIMIT 1`;

	function recordFrom(
		found: readonly PgRow[],
	): PostgresTenantKeyRecord | undefined {
		const row = found[0];
		if (row === undefined) return undefined;
		return Object.freeze(
			optionalText(row, "wrapped") === undefined
				? { state: "shredded", tombstone: tombstoneFrom(row) }
				: {
						state: "live",
						keyId: text(row, "key_id"),
						wrapped: text(row, "wrapped"),
					},
		);
	}

	async function* pages<T>(
		sql: string,
		cursorOf: (row: PgRow) => readonly string[],
		start: readonly string[],
		parse: (row: PgRow) => T,
	): AsyncGenerator<T> {
		let cursor = start;
		for (;;) {
			const page = await rows(sql, [...cursor, PAGE]);
			for (const row of page) {
				cursor = cursorOf(row);
				yield parse(row);
			}
			if (page.length < PAGE) return;
		}
	}

	function closureFrom(row: PgRow): PostgresTenantClosure {
		return Object.freeze({
			tenant: text(row, "tenant"),
			closedAt: text(row, "closed_at"),
		});
	}

	return Object.freeze<PostgresTenantKeyStore>({
		ready,

		async closure(tenant) {
			const [row] = await rows(
				`SELECT tenant, closed_at FROM ${s}.closures WHERE tenant = $1`,
				[tenant],
			);
			return row === undefined ? undefined : closureFrom(row);
		},

		close: ({ tenant, closedAt }) =>
			locked(tenant, async (client) => {
				await client.query(
					`INSERT INTO ${s}.closures (tenant, closed_at) VALUES ($1, $2)
					ON CONFLICT (tenant) DO NOTHING`,
					[tenant, closedAt],
				);
				const held = await client.query(
					`SELECT tenant, closed_at FROM ${s}.closures WHERE tenant = $1`,
					[tenant],
				);
				return closureFrom(held.rows[0] ?? {});
			}),

		closures: () =>
			pages(
				`SELECT tenant, closed_at FROM ${s}.closures
				WHERE tenant > $1 ORDER BY tenant LIMIT $2`,
				(row) => [text(row, "tenant")],
				[""],
				closureFrom,
			),

		async find(scope) {
			return recordFrom(await rows(FIND, [scope.tenant, subjectColumn(scope)]));
		},

		mint(scope, material) {
			const subject = subjectColumn(scope);
			return locked(scope.tenant, async (client) => {
				const held = recordFrom(
					(await client.query(FIND, [scope.tenant, subject])).rows,
				);
				if (held !== undefined) return held;
				await client.query(
					`INSERT INTO ${s}.keys (tenant, subject, key_id, wrapped, minted_at)
					VALUES ($1, $2, $3, $4, $5)`,
					[scope.tenant, subject, material.keyId, material.wrapped, now()],
				);
				return Object.freeze({ state: "live", ...material });
			});
		},

		async shred(tombstone) {
			const subject = subjectColumn(tombstone);
			const held = await locked(tombstone.tenant, async (client) => {
				await client.query(
					`INSERT INTO ${s}.tombstones (tenant, subject, statement, shredded_at)
					VALUES ($1, $2, $3, $4) ON CONFLICT (tenant, subject) DO NOTHING`,
					[
						tombstone.tenant,
						subject,
						tombstone.statement,
						tombstone.shreddedAt,
					],
				);
				await client.query(
					`DELETE FROM ${s}.keys
					WHERE tenant = $1 AND ($2 = '' OR subject = $2)`,
					[tombstone.tenant, subject],
				);
				const kept = await client.query(
					`SELECT tenant, subject, statement, shredded_at FROM ${s}.tombstones
					WHERE tenant = $1 AND subject = $2`,
					[tombstone.tenant, subject],
				);
				return tombstoneFrom(kept.rows[0] ?? {});
			});
			await connected((client) => client.query(`VACUUM ${s}.keys`)).catch(
				() => undefined,
			);
			return held;
		},

		tombstones: () =>
			pages(
				`SELECT tenant, subject, statement, shredded_at FROM ${s}.tombstones
				WHERE (tenant, subject) > ($1, $2) ORDER BY tenant, subject LIMIT $3`,
				(row) => [text(row, "tenant"), text(row, "subject")],
				["", ""],
				tombstoneFrom,
			),
	});
}
