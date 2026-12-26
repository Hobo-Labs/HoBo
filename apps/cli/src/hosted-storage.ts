import { createUsageEvent, parseTenantId, type UsageEvent } from "@hobo/core";
import { billingPeriod } from "@hobo/data-postgres";
import {
	BILLABLE_USAGE,
	BillingDeniedError,
	type TenantBilling,
} from "@hobo/economics-billing";
import { Pool } from "pg";

const HOUR_MS = 3_600_000;
const BYTES_PER_GB = 1_000_000_000;
const DATABASE_ANSWER_MS = 5_000;
const DATABASES_AT_ONCE = 8;

export interface StorageDatabase {
	readonly tenantId: string;
	readonly resource: string;
	measureBytes(): Promise<number>;
}

export async function postgresDatabaseBytes(
	connectionString: string,
): Promise<number> {
	const pool = new Pool({
		connectionString,
		max: 1,
		connectionTimeoutMillis: DATABASE_ANSWER_MS,
		query_timeout: DATABASE_ANSWER_MS,
	});
	pool.on("error", () => undefined);
	try {
		const { rows } = await pool.query<{ bytes: string }>(
			"SELECT pg_catalog.pg_database_size(pg_catalog.current_database()) AS bytes",
		);
		const bytes = Number(rows[0]?.bytes);
		if (!Number.isSafeInteger(bytes))
			throw new Error("the database size could not be read");
		return bytes;
	} finally {
		await pool.end();
	}
}

function storageUsage(
	{ tenantId, resource }: StorageDatabase,
	startMs: number,
	bytes: number,
): UsageEvent {
	const month = billingPeriod(startMs);
	const timestamp = new Date(startMs).toISOString();
	return createUsageEvent({
		...BILLABLE_USAGE.storage,
		usageKey: `storage:${resource}:${timestamp}`,
		tenantId: parseTenantId(tenantId),
		resource,
		quantity:
			((bytes / BYTES_PER_GB) * HOUR_MS) / (month.endsAtMs - month.startsAtMs),
		timestamp,
	});
}

export function createStorageMeter({
	databases,
	billing,
	nowMs,
	onFailure,
}: {
	readonly databases: readonly StorageDatabase[];
	readonly billing: Pick<TenantBilling, "emit">;
	readonly nowMs: () => number;
	readonly onFailure: (resource: string, message: string) => void;
}): (signal: AbortSignal) => Promise<void> {
	const sampled = new Map<StorageDatabase, number>();
	const unbilled = new Set<UsageEvent>();
	const reason = (error: Error) => error.message || error.name;

	async function record(usage: UsageEvent): Promise<boolean> {
		try {
			await billing.emit(usage);
			unbilled.delete(usage);
			return true;
		} catch (error) {
			const refused = error instanceof BillingDeniedError;
			if (refused) unbilled.delete(usage);
			onFailure(
				usage.resource,
				error instanceof Error ? reason(error) : "the usage was not recorded",
			);
			return refused;
		}
	}

	async function sample(database: StorageDatabase) {
		const startMs = Math.floor(nowMs() / HOUR_MS) * HOUR_MS;
		if (sampled.get(database) === startMs) return;
		let bytes: number;
		try {
			bytes = await database.measureBytes();
		} catch (error) {
			onFailure(
				database.resource,
				error instanceof Error ? reason(error) : "the size could not be read",
			);
			return;
		}
		const usage = storageUsage(database, startMs, bytes);
		unbilled.add(usage);
		sampled.set(database, startMs);
		await record(usage);
	}

	return async (signal) => {
		for (const usage of [...unbilled])
			if (signal.aborted || !(await record(usage))) break;
		const waiting = databases.values();
		await Promise.all(
			Array.from({ length: DATABASES_AT_ONCE }, async () => {
				for (const database of waiting) {
					if (signal.aborted) return;
					await sample(database);
				}
			}),
		);
	};
}
