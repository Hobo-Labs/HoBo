import { openSqlite } from "@hobo/core/sqlite";
import { installNodeSqlite } from "@hobo/data-node-sqlite";
import { serveActorProcess } from "../../src/actor-process.js";

const [path = "", leaseTtlMs = ""] = process.argv.slice(2);
installNodeSqlite();
const database = openSqlite(path, { timeout: 10_000 });
database.exec(`PRAGMA synchronous = FULL;
CREATE TABLE IF NOT EXISTS leases (key TEXT PRIMARY KEY, fence INTEGER NOT NULL, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS events (key TEXT NOT NULL, seq INTEGER NOT NULL, id TEXT NOT NULL, PRIMARY KEY (key, seq));`);
const fences = new Map<string, number>();

function transaction<T>(run: () => T): T {
	database.exec("BEGIN IMMEDIATE");
	try {
		const result = run();
		database.exec("COMMIT");
		return result;
	} catch (error) {
		database.exec("ROLLBACK");
		throw error;
	}
}

function lease(key: string) {
	const row = database
		.prepare("SELECT fence, expires FROM leases WHERE key = ?")
		.get(key);
	return { fence: Number(row?.fence ?? 0), expires: Number(row?.expires ?? 0) };
}

const eventIds = (key: string) =>
	database
		.prepare("SELECT id FROM events WHERE key = ? ORDER BY seq")
		.all(key)
		.map(({ id }) => String(id));

serveActorProcess({
	async acquire(key) {
		return transaction(() => {
			const { fence, expires } = lease(key);
			if (expires > Date.now()) throw new Error("lease conflict");
			database
				.prepare("INSERT OR REPLACE INTO leases VALUES (?, ?, ?)")
				.run(key, fence + 1, Date.now() + Number(leaseTtlMs));
			fences.set(key, fence + 1);
			return BigInt(fence + 1);
		});
	},
	async append(key, eventId, expectedRevision) {
		return transaction(() => {
			const { fence, expires } = lease(key);
			if (fences.get(key) !== fence || expires <= Date.now())
				throw new Error("stale lease");
			const revision = eventIds(key).length;
			if (revision !== expectedRevision) throw new Error("revision conflict");
			database
				.prepare("INSERT INTO events VALUES (?, ?, ?)")
				.run(key, revision + 1, eventId);
			return revision + 1;
		});
	},
	async read(key) {
		return eventIds(key);
	},
	async release(key) {
		database
			.prepare("UPDATE leases SET expires = 0 WHERE key = ? AND fence = ?")
			.run(key, fences.get(key) ?? 0);
	},
});
