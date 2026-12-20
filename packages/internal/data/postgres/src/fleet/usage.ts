import { randomUUID } from "node:crypto";
import {
	billingPeriod,
	FLEET_USAGE_UNITS,
	type FleetUsageUnit,
} from "@hobo/economics-backend-routing";
import { PostgresDataError } from "../errors.js";
import type { FleetLayout } from "./layout.js";
import { column, type PostgresBackend, parseCount } from "./sql.js";

export {
	type BillingPeriod,
	billingPeriod,
	FLEET_USAGE_UNITS,
	type FleetUsageUnit,
} from "@hobo/economics-backend-routing";

// parallel-type-allowed: the parsed in-process measurement read back through readUsage; the proto PostgresFleetUsage is its wire projection.
export type PostgresFleetUsage = {
	readonly period: string;
	readonly unit: FleetUsageUnit;
	readonly used: number;
};

function parseUnit(value: string): FleetUsageUnit {
	const unit = FLEET_USAGE_UNITS.find((candidate) => candidate === value);
	if (unit === undefined)
		throw new PostgresDataError(
			"FLEET_RECORD_INVALID",
			"usage row carries an unknown unit",
		);
	return unit;
}

export async function addUsage(
	backend: PostgresBackend,
	layout: FleetLayout,
	usage: PostgresFleetUsage,
): Promise<void> {
	if (!Number.isSafeInteger(usage.used) || usage.used < 0)
		throw new PostgresDataError(
			"FLEET_RECORD_INVALID",
			"usage must be a non-negative integer",
		);
	if (usage.used === 0) return;
	await backend.executor.query(
		`INSERT INTO ${layout.usageTable} (period, unit, used, updated_at)
		VALUES ($1::text, $2::text, $3::bigint, clock_timestamp())
		ON CONFLICT (period, unit) DO UPDATE
		SET used = ${layout.usageTable}.used + EXCLUDED.used, updated_at = EXCLUDED.updated_at`,
		[usage.period, usage.unit, usage.used],
	);
}

export async function readUsage(
	backend: PostgresBackend,
	layout: FleetLayout,
	period: string,
): Promise<readonly PostgresFleetUsage[]> {
	const result = await backend.executor.query(
		`SELECT period, unit, used::text AS used FROM ${layout.usageTable}
		WHERE period = $1::text ORDER BY unit`,
		[period],
	);
	return result.rows.map((row) => ({
		period: column(row, "period"),
		unit: parseUnit(column(row, "unit")),
		used: parseCount(column(row, "used"), "used"),
	}));
}

export async function measureStorageBytes(
	backend: PostgresBackend,
): Promise<number> {
	const result = await backend.executor.query(
		"SELECT pg_database_size(current_database())::text AS bytes",
	);
	return parseCount(column(result.rows[0] ?? {}, "bytes"), "bytes");
}

export type UsageMeter = {
	record(backendId: string, statements?: number): void;
	pending(backendId: string): number;
	readOperations(
		backend: PostgresBackend,
		layout: FleetLayout,
		period: string,
	): Promise<number>;
	flush(
		backends: readonly PostgresBackend[],
		layout: FleetLayout,
		nowMs: number,
	): Promise<void>;
};

export function createUsageMeter(): UsageMeter {
	const counts = new Map<string, number>();
	const active = new Set<string>();
	const streams = new Map<
		string,
		{
			key: string;
			acknowledged: bigint;
			batch?: { period: string; used: number; table: string };
		}
	>();
	async function settle(backend: PostgresBackend, layout: FleetLayout) {
		const id = backend.id;
		const stream = streams.get(id);
		const batch = stream?.batch;
		if (!stream || !batch) return;
		if (batch.table !== layout.usageTable)
			throw new PostgresDataError(
				"FLEET_RECORD_INVALID",
				"pending usage belongs to another table",
			);
		const revision = stream.acknowledged + 1n;
		await backend.executor.query(
			`WITH claimed AS (
				INSERT INTO ${layout.usageTable}_cursors AS cursor_row (meter, revision)
				VALUES ($4::uuid, $5::numeric)
				ON CONFLICT (meter) DO UPDATE SET revision = EXCLUDED.revision
				WHERE cursor_row.revision < EXCLUDED.revision
				RETURNING 1
			)
			INSERT INTO ${layout.usageTable} (period, unit, used, updated_at)
			SELECT $1::text, $2::text, $3::bigint, clock_timestamp() FROM claimed
			ON CONFLICT (period, unit) DO UPDATE
			SET used = ${layout.usageTable}.used + EXCLUDED.used, updated_at = EXCLUDED.updated_at`,
			[batch.period, "operations", batch.used, stream.key, String(revision)],
		);
		counts.set(id, (counts.get(id) ?? 0) - batch.used);
		stream.acknowledged = revision;
		delete stream.batch;
	}

	return {
		record(backendId, statements = 1) {
			const total = (counts.get(backendId) ?? 0) + statements;
			if (
				!Number.isSafeInteger(statements) ||
				statements < 0 ||
				!Number.isSafeInteger(total)
			)
				throw new PostgresDataError(
					"FLEET_RECORD_INVALID",
					"usage increment or total is outside the safe count range",
				);
			counts.set(backendId, total);
		},
		pending(backendId) {
			return counts.get(backendId) ?? 0;
		},
		async readOperations(backend, layout, period) {
			const id = backend.id;
			if (active.has(id))
				throw new PostgresDataError(
					"FLEET_RECORD_INVALID",
					"usage measurement overlaps another operation",
				);
			active.add(id);
			try {
				await settle(backend, layout);
				const counters = await readUsage(backend, layout, period);
				const used =
					(counters.find((entry) => entry.unit === "operations")?.used ?? 0) +
					(counts.get(id) ?? 0);
				if (!Number.isSafeInteger(used))
					throw new PostgresDataError(
						"FLEET_RECORD_INVALID",
						"combined usage exceeds the safe count range",
					);
				return used;
			} finally {
				active.delete(id);
			}
		},
		async flush(backends, layout, nowMs) {
			const period = billingPeriod(nowMs).id;
			await Promise.all(
				backends.map(async (backend) => {
					const id = backend.id;
					const used = counts.get(id) ?? 0;
					if (used === 0 || active.has(id)) return;
					active.add(id);
					try {
						const stream = streams.get(id) ?? {
							key: randomUUID(),
							acknowledged: 0n,
						};
						stream.batch ??= { period, used, table: layout.usageTable };
						streams.set(id, stream);
						await settle(backend, layout);
					} catch {
						return;
					} finally {
						active.delete(id);
					}
				}),
			);
		},
	};
}
