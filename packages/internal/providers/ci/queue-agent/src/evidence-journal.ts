import { openSqlite } from "@hobo/core/sqlite";
import { z } from "zod";

const hint = z.object({ digest: z.string(), number: z.int().nonnegative() });

export function createEvidenceJournal(path: string) {
	const db = openSqlite(path);
	try {
		db.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS evidence_delivery(
            digest TEXT PRIMARY KEY, target TEXT NOT NULL, number INTEGER NOT NULL,
            received INTEGER NOT NULL, done INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS evidence_pending ON evidence_delivery(target,done,received);
        CREATE TABLE IF NOT EXISTS evidence_active(
 target TEXT NOT NULL, number INTEGER NOT NULL, checked INTEGER NOT NULL,
 PRIMARY KEY(target,number)
 );
 CREATE TABLE IF NOT EXISTS evidence_cursor(
            target TEXT PRIMARY KEY, page INTEGER NOT NULL, due INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS evidence_review(
            target TEXT PRIMARY KEY, digest TEXT NOT NULL, completed INTEGER NOT NULL
        );
        `);
	} catch (error) {
		db.close();
		throw error;
	}
	const statement = (sql: string) => db.prepare(sql);
	return {
		offer(target: string, number: number, digest: string, time: number) {
			statement(
				"DELETE FROM evidence_delivery WHERE done=1 AND received<?",
			).run(time - 7 * 86400000);
			return (
				statement(
					"INSERT OR IGNORE INTO evidence_delivery(digest,target,number,received) SELECT ?,?,?,? WHERE (SELECT count(*) FROM evidence_delivery WHERE done=0)<4096",
				).run(digest, target, number, time).changes === 1
			);
		},
		pending(target: string) {
			return statement(
				"SELECT digest,number FROM evidence_delivery WHERE target=? AND done=0 ORDER BY received,rowid LIMIT 5",
			)
				.all(target)
				.map((row) => hint.parse(row));
		},
		acknowledge(digest: string) {
			statement("UPDATE evidence_delivery SET done=1 WHERE digest=?").run(
				digest,
			);
		},
		revisit(target: string) {
			return statement(
				"SELECT number FROM evidence_active WHERE target=? ORDER BY checked,rowid LIMIT 2",
			)
				.all(target)
				.map(
					(row) => z.object({ number: z.int().positive() }).parse(row).number,
				);
		},
		tracked(target: string, number: number, terminal: boolean, time: number) {
			if (terminal)
				statement(
					"DELETE FROM evidence_active WHERE target=? AND number=?",
				).run(target, number);
			else
				statement(
					"INSERT OR REPLACE INTO evidence_active(target,number,checked) VALUES(?,?,?)",
				).run(target, number, time);
		},
		cursor(target: string) {
			const row = statement(
				"SELECT page,due FROM evidence_cursor WHERE target=?",
			).get(target);
			return row
				? z.object({ page: z.int().positive(), due: z.int() }).parse(row)
				: { page: 1, due: 0 };
		},
		advance(target: string, page: number, due: number) {
			statement("INSERT OR REPLACE INTO evidence_cursor VALUES(?,?,?)").run(
				target,
				page,
				due,
			);
		},
		reviewed(target: string, digest: string) {
			return !!statement(
				"SELECT 1 FROM evidence_review WHERE target=? AND digest=?",
			).get(target, digest);
		},
		remember(target: string, digest: string, time: number) {
			statement("DELETE FROM evidence_review WHERE completed<?").run(
				time - 30 * 86400000,
			);
			statement("INSERT OR REPLACE INTO evidence_review VALUES(?,?,?)").run(
				target,
				digest,
				time,
			);
		},
		close: () => db.close(),
	};
}
