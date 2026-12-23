import { randomUUID } from "node:crypto";
import {
	type EngineBinding,
	type EngineConformanceResult,
	type EngineHarness,
	NATIVE_CONFORMANCE_CASE_IDS,
	runEngineConformance,
} from "@hobo/data-core";
import type { PostgresEventStore } from "@hobo/data-eventstore-postgres";
import {
	createPgExecutor,
	createPostgresEngine,
	quoteIdentifier,
} from "@hobo/data-postgres";
import type { DurableEventStore } from "@hobo-labs/core";
import pg from "pg";

import { openCdStore } from "../../src/cd-store.js";

const CONNECT_TIMEOUT_MS = 15_000;
const CLEANUP_QUERY_TIMEOUT_MS = 20_000;

export function hostedServerUrl(value: string, password: string): string {
	const url = new URL(value);
	if (url.protocol !== "postgres:" && url.protocol !== "postgresql:")
		throw new Error("a hosted server is named by a postgres:// URL");
	if (url.password !== "")
		throw new Error(
			"a hosted server's URL carries no password; keep it in the owner's store",
		);
	if (url.search !== "?sslmode=require")
		throw new Error(
			"a hosted server's URL has sslmode=require as its only parameter",
		);
	if (password === "")
		throw new Error("the owner's store holds no password for this server");
	url.password = encodeURIComponent(password);
	return url.toString();
}

export type ServerIdentity = {
	readonly cluster: string;
	readonly version: string;
};

const SUBSCRIPTIONS =
	"SELECT subname::text AS name FROM pg_subscription WHERE subdbid = (SELECT oid FROM pg_database WHERE datname = current_database())";
const SLOTS =
	"SELECT slot_name::text AS name FROM pg_replication_slots WHERE database = current_database()";
const PUBLICATIONS = "SELECT pubname::text AS name FROM pg_publication";

async function namesIn(
	client: pg.Client,
	sql: string,
): Promise<readonly string[]> {
	return (await client.query<{ name: string }>(sql)).rows.map(
		(row) => row.name,
	);
}

export interface HostedDatabase {
	readonly name: string;
	readonly url: string;
	readonly pool: pg.Pool;
	identity(): Promise<ServerIdentity>;
	replicationObjects(): Promise<readonly string[]>;
	drop(): Promise<void>;
}

async function withClient<T>(
	serverUrl: string,
	body: (client: pg.Client) => Promise<T>,
): Promise<T> {
	const client = new pg.Client({
		connectionString: serverUrl,
		connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
		query_timeout: CLEANUP_QUERY_TIMEOUT_MS,
	});
	client.on("error", () => {});
	await client.connect();
	try {
		return await body(client);
	} finally {
		await client.end();
	}
}

export async function createHostedDatabase(
	serverUrl: string,
): Promise<HostedDatabase> {
	const name = `hobo_hosted_${randomUUID().replaceAll("-", "")}`;
	const url = new URL(serverUrl);
	url.pathname = `/${name}`;
	await withClient(serverUrl, (client) =>
		client.query(`CREATE DATABASE ${quoteIdentifier(name)}`),
	);
	const pool = new pg.Pool({
		connectionString: url.toString(),
		connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
		max: 8,
	});
	pool.on("error", () => {});

	return {
		name,
		url: url.toString(),
		pool,
		identity: () =>
			withClient(url.toString(), async (client) => {
				const { rows } = await client.query<ServerIdentity>(
					"SELECT system_identifier::text AS cluster, current_setting('server_version') AS version FROM pg_control_system()",
				);
				if (rows[0] === undefined)
					throw new Error("the server has no identity");
				return rows[0];
			}),
		replicationObjects: () =>
			withClient(url.toString(), async (client) => [
				...(await namesIn(client, SUBSCRIPTIONS)),
				...(await namesIn(client, SLOTS)),
				...(await namesIn(client, PUBLICATIONS)),
			]),
		async drop() {
			try {
				await withClient(url.toString(), async (client) => {
					for (const subscription of await namesIn(client, SUBSCRIPTIONS)) {
						const quoted = quoteIdentifier(subscription);
						await client.query(`ALTER SUBSCRIPTION ${quoted} DISABLE`);
						await client.query(
							`ALTER SUBSCRIPTION ${quoted} SET (slot_name = NONE)`,
						);
						await client.query(`DROP SUBSCRIPTION ${quoted}`);
					}
					await client.query(
						"SELECT pg_terminate_backend(active_pid, 10000) FROM pg_replication_slots WHERE database = current_database() AND active",
					);
					await client.query(
						"SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE database = current_database()",
					);
				});
			} finally {
				await withClient(serverUrl, (client) =>
					client.query(
						`DROP DATABASE IF EXISTS ${quoteIdentifier(name)} WITH (FORCE)`,
					),
				);
				void pool.end();
			}
		},
	};
}

export async function replicateBetween(
	source: HostedDatabase,
	target: HostedDatabase,
	now: string,
): Promise<readonly EngineConformanceResult[]> {
	const opened: EngineBinding[] = [];
	let namespaces = 0;
	const engine = (
		database: HostedDatabase,
		namespace: string,
		nativeSourceConnection?: () => string,
	) => {
		const binding = createPostgresEngine({
			executor: createPgExecutor(database.pool),
			namespace,
			ephemeral: true,
			clock: () => now,
			...(nativeSourceConnection && { nativeSourceConnection }),
		});
		opened.unshift(binding);
		return binding;
	};
	const freshNamespace = () => {
		namespaces += 1;
		return `hosted_${namespaces}`;
	};
	const harness: EngineHarness = {
		create: () => engine(source, freshNamespace()),
		createNativePair() {
			const namespace = freshNamespace();
			return {
				source: engine(source, namespace),
				target: engine(target, namespace, () => source.url),
			};
		},
	};
	try {
		const report = await runEngineConformance({
			engine: harness,
			now,
			only: NATIVE_CONFORMANCE_CASE_IDS,
		});
		return report.results;
	} finally {
		await Promise.allSettled(opened.map((binding) => binding.close()));
	}
}

type Tally = { readonly applied: number };

function canFold(store: DurableEventStore): store is PostgresEventStore {
	return "fold" in store;
}

export async function foldPoisonTwice(database: HostedDatabase, now: string) {
	const streamId = "hosted:poison";
	const open = () =>
		openCdStore(
			{
				backend: "postgres",
				url: database.url,
				poolSize: 4,
				statementTimeoutMs: 30_000,
				minMajorVersion: 16,
			},
			{ now: () => Date.parse(now) },
		);
	const fold = async (append: boolean) => {
		const { store, close } = await open();
		try {
			if (!canFold(store)) throw new Error("the opened store cannot fold");
			if (append)
				await store.append(
					streamId,
					[
						{ type: "hosted.Poison", data: {} },
						{ type: "hosted.Applied", data: {} },
					],
					{
						expectedSeq: 0,
						actor: { kind: "system", id: "hosted-postgres" },
						tenant: "hosted",
					},
				);
			const { state, quarantined } = await store.fold<Tally>(streamId, {
				initialState: { applied: 0 },
				handlers: {
					"hosted.Poison": () => {
						throw new Error("poison");
					},
					"hosted.Applied": ({ applied }) => ({ applied: applied + 1 }),
				},
			});
			const types: string[] = [];
			for await (const event of store.read(streamId)) types.push(event.type);
			return { applied: state.applied, quarantined, types };
		} finally {
			await close();
		}
	};
	return { first: await fold(true), reopened: await fold(false) };
}
