import { randomUUID } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import { fromBinary, toBinary } from "@hobo/core/protobuf";
import type { SqliteConnection } from "@hobo/core/sqlite";
import {
	AgentCapacitySchema,
	AgentRouteSchema,
} from "./_generated/agent_task_pb.js";
import {
	parseAgentCapacity,
	parseAgentRoute,
} from "./_generated/cue/data_models/parse.js";
import type {
	AgentCapacity,
	AgentRoute,
} from "./_generated/cue/data_models/types.js";
import { FatalError } from "./errors.js";
import { isJsonNumber, isJsonString } from "./json.js";

export interface AgentBudgetWindow {
	readonly database: SqliteConnection;
	readonly id: string;
	readonly startsAtMs: number;
	readonly expiresAtMs: number;
}

type Entries<T> = Pick<Map<string, T>, "get"> & {
	set(key: string, value: T): void;
};
export interface BudgetState {
	usage: Entries<AgentCapacity>;
	billing: Entries<Readonly<AgentRoute>>;
	quota: Entries<number>;
	cooldown: Entries<number>;
	atomic<T>(run: () => T): T;
	hold?(): { check(): void; consume(): void };
	admit?(now: number, duration: number): void;
}

export class AgentBudgetWindowUnavailable extends FatalError {}

function unavailable() {
	return new AgentBudgetWindowUnavailable("agent budget window unavailable");
}

function validateWindow({ id, startsAtMs, expiresAtMs }: AgentBudgetWindow) {
	if (
		!isJsonString(id) ||
		!/^[a-zA-Z0-9._-]{1,128}$/.test(id) ||
		!Number.isSafeInteger(startsAtMs) ||
		startsAtMs < 0 ||
		!Number.isSafeInteger(expiresAtMs) ||
		expiresAtMs <= startsAtMs
	)
		throw unavailable();
}

function transaction<T>(db: SqliteConnection, run: () => T) {
	try {
		db.exec("BEGIN IMMEDIATE");
		try {
			const result = run();
			db.exec("COMMIT");
			return result;
		} catch (error) {
			db.exec("ROLLBACK");
			throw error;
		}
	} catch (error) {
		if (error instanceof FatalError) throw error;
		throw unavailable();
	}
}

export function initializeAgentBudgetWindow(window: AgentBudgetWindow) {
	validateWindow(window);
	const { database: db, id, startsAtMs, expiresAtMs } = window;
	transaction(db, () => {
		db.exec(`CREATE TABLE agent_budget_window (
 singleton INTEGER PRIMARY KEY CHECK(singleton=1), window_id TEXT NOT NULL,
 start_ms INTEGER NOT NULL,end_ms INTEGER NOT NULL,version INTEGER NOT NULL
 ) STRICT;
 CREATE TABLE agent_budget_records (
 kind TEXT NOT NULL, key TEXT NOT NULL, payload BLOB NOT NULL,
 PRIMARY KEY(kind,key)
 ) STRICT;
 CREATE TABLE agent_budget_holds (ticket TEXT PRIMARY KEY) STRICT;
 CREATE TABLE agent_budget_pauses (
 kind TEXT NOT NULL, key TEXT NOT NULL, until_ms INTEGER NOT NULL,
 PRIMARY KEY(kind,key)
 ) STRICT;`);
		db.prepare("INSERT INTO agent_budget_window VALUES(1,?,?,?,1)").run(
			id,
			startsAtMs,
			expiresAtMs,
		);
	});
}

function records<T>(
	db: SqliteConnection,
	kind: string,
	read: (bytes: Uint8Array) => T,
	write: (value: T) => Uint8Array,
): Entries<T> {
	const lookup = db.prepare(
		"SELECT payload FROM agent_budget_records WHERE kind=? AND key=?",
	);
	const save = db.prepare(
		"INSERT INTO agent_budget_records VALUES(?,?,?) ON CONFLICT(kind,key) DO UPDATE SET payload=excluded.payload",
	);
	return {
		get(key) {
			const row = lookup.get(kind, key);
			if (!row) return;
			if (!(row.payload instanceof Uint8Array) || !row.payload.length)
				throw unavailable();
			return read(row.payload);
		},
		set(key, value) {
			if (Number(save.run(kind, key, write(value)).changes) !== 1)
				throw unavailable();
		},
	};
}

function pauses(db: SqliteConnection, kind: string): Entries<number> {
	const lookup = db.prepare(
		"SELECT until_ms FROM agent_budget_pauses WHERE kind=? AND key=?",
	);
	lookup.setReadBigInts(false);
	const save = db.prepare(
		"INSERT INTO agent_budget_pauses VALUES(?,?,?) ON CONFLICT(kind,key) DO UPDATE SET until_ms=excluded.until_ms",
	);
	return {
		get(key) {
			const row = lookup.get(kind, key);
			if (!row) return;
			const until = row.until_ms;
			if (!isJsonNumber(until) || !Number.isSafeInteger(until) || until <= 0)
				throw unavailable();
			return until;
		},
		set(key, value) {
			if (Number(save.run(kind, key, value).changes) !== 1) throw unavailable();
		},
	};
}

function capacity(bytes: Uint8Array) {
	const {
		attempts,
		concurrent,
		contextBytes,
		durationMs,
		spendMicros,
		tokens,
		toolCalls,
	} = fromBinary(AgentCapacitySchema, bytes);
	if (!attempts) throw unavailable();
	return parseAgentCapacity({
		attempts,
		concurrent,
		contextBytes,
		durationMs,
		spendMicros,
		tokens,
		toolCalls,
	});
}

function route(bytes: Uint8Array) {
	const { billing, provider } = fromBinary(AgentRouteSchema, bytes);
	return Object.freeze(parseAgentRoute({ billing, provider }));
}

export function memoryBudgetState(): BudgetState {
	return {
		usage: new Map(),
		billing: new Map(),
		quota: new Map(),
		cooldown: new Map(),
		atomic: (run) => run(),
	};
}
export function sqliteBudgetState(window: AgentBudgetWindow): BudgetState {
	validateWindow(window);
	const { database: db, id, startsAtMs, expiresAtMs } = window;
	function atomic<T>(run: () => T) {
		return transaction(db, () => {
			const current = db
				.prepare(
					"SELECT 1 FROM agent_budget_window WHERE singleton=1 AND version=1 AND window_id=? AND start_ms=? AND end_ms=?",
				)
				.get(id, startsAtMs, expiresAtMs);
			if (!current) throw unavailable();
			return run();
		});
	}
	return atomic(() => ({
		atomic,
		hold() {
			const ticket = randomUUID();
			if (
				Number(
					db.prepare("INSERT INTO agent_budget_holds VALUES (?)").run(ticket)
						.changes,
				) !== 1
			)
				throw unavailable();
			return {
				check() {
					if (
						!db
							.prepare("SELECT 1 FROM agent_budget_holds WHERE ticket=?")
							.get(ticket)
					)
						throw new FatalError("reservation already settled");
				},
				consume() {
					if (
						Number(
							db
								.prepare("DELETE FROM agent_budget_holds WHERE ticket=?")
								.run(ticket).changes,
						) !== 1
					)
						throw new FatalError("reservation already settled");
				},
			};
		},
		admit(now: number, duration: number) {
			if (
				now < startsAtMs ||
				now >= expiresAtMs ||
				duration > expiresAtMs - now
			)
				throw new FatalError("agent budget window inactive");
		},
		usage: records<AgentCapacity>(db, "usage", capacity, (value) =>
			toBinary(AgentCapacitySchema, create(AgentCapacitySchema, value)),
		),
		billing: records<Readonly<AgentRoute>>(db, "billing", route, (value) =>
			toBinary(AgentRouteSchema, create(AgentRouteSchema, value)),
		),
		quota: pauses(db, "quota"),
		cooldown: pauses(db, "cooldown"),
	}));
}
