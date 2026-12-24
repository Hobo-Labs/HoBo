import { constants } from "node:fs";
import { open } from "node:fs/promises";

type InventoryKind =
	| "web"
	| "worker"
	| "database"
	| "volume"
	| "scheduled-job"
	| "hostname"
	| "secret-reference"
	| "config"
	| "network"
	| "service-reference"
	| "variable-reference"
	| "manifest";
type Disposition = "adopt" | "recreate" | "move-separately" | "unsupported";

export interface InventoryEntry {
	readonly id: string;
	readonly kind: InventoryKind;
	readonly disposition: Disposition;
	readonly reason: string;
}

export const reasons = {
	service:
		"Review the target runtime and verify the new service before switching traffic.",
	volume: "Verify ownership, data size and restore before moving this volume.",
	database:
		"Measure data, check backup and restore, then rehearse a separate cutover.",
	storedData:
		"This image keeps data in a volume and may be a database. Ask its owner before recreating it, and move its data separately.",
	secret:
		"An owner must resolve this reference in the destination before apply.",
	hostname: "Verify ownership and routing before reusing this hostname.",
	config:
		"Check this configuration for private values, then recreate it at the destination.",
	network:
		"Recreate this network at the destination and check which services can reach it.",
	schedule:
		"Recreate this schedule at the destination and stop the source schedule at cutover.",
} as const;

export const resourceName = /^[a-z0-9][a-z0-9_.-]{0,127}$/iu;
const MAX_INPUT_BYTES = 1024 * 1024;

const databaseRepositories = new Set([
	"cassandra",
	"clickhouse",
	"clickhouse-server",
	"cockroach",
	"couchdb",
	"elasticsearch",
	"influxdb",
	"keydb",
	"mariadb",
	"mariadb-galera",
	"mongo",
	"mongodb",
	"mongodb-atlas-local",
	"mongodb-community-server",
	"mongodb-enterprise-server",
	"mongodb-sharded",
	"mysql",
	"mysql-cluster",
	"mysql-server",
	"mysql/community-server",
	"mysql/enterprise-server",
	"neo4j",
	"opensearch",
	"percona",
	"percona-distribution-postgresql",
	"percona-server",
	"percona-server-mongodb",
	"percona-xtradb-cluster",
	"pgvector",
	"postgis",
	"postgres",
	"postgresql",
	"postgresql-repmgr",
	"redis",
	"redis-cluster",
	"redis-stack",
	"redis-stack-server",
	"timescaledb",
	"timescaledb-ha",
	"valkey",
	"valkey-bundle",
	"valkey-cluster",
]);

export function isDatabaseImage(image: string): boolean {
	const path = image.toLowerCase().split("/");
	const name = (path.at(-1)?.split(/[:@]/u)[0] ?? "").replace(
		/-\d[\d.]*(?:-c\d+s)?$/u,
		"",
	);
	return (
		databaseRepositories.has(name) ||
		databaseRepositories.has(`${path.at(-2)}/${name}`)
	);
}

export class Inventory {
	readonly #entries = new Map<string, InventoryEntry>();
	readonly #requirements = new Map<string, Set<string>>();

	record(
		id: string,
		kind: InventoryKind,
		disposition: Disposition,
		reason: string,
	) {
		this.#entries.set(id, { id, kind, disposition, reason });
	}

	find(id: string): InventoryEntry | undefined {
		return this.#entries.get(id);
	}

	has(id: string): boolean {
		return this.#entries.has(id);
	}

	require(id: string, required: string) {
		const found = this.#requirements.get(id) ?? new Set();
		this.#requirements.set(id, found.add(required));
	}

	requirements(id: string): string[] {
		return [...(this.#requirements.get(id) ?? [])];
	}

	entries(): InventoryEntry[] {
		return [...this.#entries.values()];
	}
}

export async function readBoundedText(
	path: string,
): Promise<string | undefined> {
	const file = await open(
		path,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	try {
		const before = await file.stat();
		if (!before.isFile() || before.size > MAX_INPUT_BYTES) return undefined;
		const bytes = Buffer.alloc(before.size);
		const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
		const after = await file.stat();
		if (
			bytesRead !== before.size ||
			after.size !== before.size ||
			after.mtimeMs !== before.mtimeMs
		)
			return undefined;
		return bytes.toString("utf8").replace(/^\uFEFF/u, "");
	} finally {
		await file.close();
	}
}
