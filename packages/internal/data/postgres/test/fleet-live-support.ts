import pg from "pg";
import {
	ensureFleetControlTables,
	type FleetLayout,
	type PostgresBackend,
	parseFleetLayout,
	quoteIdentifier,
	type SqlExecutor,
	type SqlSession,
} from "../src/index.js";
import {
	type CompanionDatabase,
	createCompanionDatabase,
	freshNamespace,
	livePool,
	liveUrlFor,
} from "./engine-support.js";

export const layout: FleetLayout = parseFleetLayout({
	dataPrefix: "app_",
	controlPrefix: "fleet_",
});

export type LiveBackend = PostgresBackend & {
	readonly run: (sql: string) => Promise<void>;
	readonly texts: (sql: string) => Promise<readonly (string | null)[]>;
	readonly fault: {
		up: boolean;
		loseReplyTo: RegExp | undefined;
	};
};

function sessionOn(client: pg.ClientBase, fault: LiveBackend["fault"]) {
	const session: SqlSession = {
		async query(sql, parameters) {
			if (!fault.up)
				throw Object.assign(new Error("connect ECONNREFUSED"), {
					code: "ECONNREFUSED",
				});
			const { rows } = await client.query(
				sql,
				parameters ? [...parameters] : [],
			);
			if (fault.loseReplyTo?.test(sql)) {
				fault.loseReplyTo = undefined;
				throw new Error("connection terminated");
			}
			return { rows };
		},
	};
	return session;
}

export type LiveFleet = {
	readonly backend: (
		id: string,
		settings?: Readonly<Record<string, string>>,
	) => Promise<LiveBackend>;
	readonly close: () => Promise<void>;
};

export function openLiveFleet(): LiveFleet {
	const admin = livePool(1);
	const pools: pg.Pool[] = [];
	let ownDatabase: Promise<CompanionDatabase> | undefined;
	return {
		async backend(id, settings = {}) {
			const schema = freshNamespace();
			ownDatabase ??= createCompanionDatabase(admin);
			const database = await ownDatabase;
			await database.pool.query(`CREATE SCHEMA ${quoteIdentifier(schema)}`);
			const options = Object.entries({ ...settings, search_path: schema })
				.map(([name, value]) => `-c ${name}=${value}`)
				.join(" ");
			const pool = new pg.Pool({
				connectionString: liveUrlFor(database.name),
				options,
				max: 3,
			});
			pool.on("error", () => {});
			pools.push(pool);
			const fault: LiveBackend["fault"] = { up: true, loseReplyTo: undefined };
			const executor: SqlExecutor = {
				async session(run) {
					const client = await pool.connect();
					let discard = true;
					try {
						const result = await run(sessionOn(client, fault));
						discard = false;
						return result;
					} finally {
						client.release(discard);
					}
				},
				query: (sql, parameters) =>
					executor.session((session) => session.query(sql, parameters)),
			};
			const backend: LiveBackend = {
				id,
				executor,
				fault,
				run: async (sql) => {
					await pool.query(sql);
				},
				texts: async (sql) =>
					(await pool.query({ text: sql, rowMode: "array" })).rows.flat(),
			};
			await ensureFleetControlTables(backend, layout);
			return backend;
		},
		async close() {
			await Promise.all(pools.map((pool) => pool.end()));
			await (await ownDatabase)?.drop(admin);
			await admin.end();
		},
	};
}
