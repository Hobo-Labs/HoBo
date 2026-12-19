import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
	type PactInteraction,
	parsePactDocument,
} from "@hobo/testing-contract-harness";
import type { RawAccess } from "rivetkit/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRivetQueueActor } from "../../src/rivet-queue-runtime.js";

const PACT_PATH = fileURLToPath(
	new URL("../pacts/rivet-queue-actor-http.pact.json", import.meta.url),
);
const pact = parsePactDocument(
	JSON.parse(readFileSync(PACT_PATH, "utf8")),
	PACT_PATH,
);

const MINTED_ID = "00000000-0000-4000-8000-000000000002";
const CLOCK_MS = 1000;
const ENQUEUED_BODY = { body: 1 };
const ENQUEUE = "enqueue a new message under key";
const DEQUEUE = "dequeue the message enqueued under key";

const preconditions = new Map([
	["enqueue key with a changed body after key was enqueued", [ENQUEUE]],
	["enqueue the same message under key again", [ENQUEUE]],
	[DEQUEUE, [ENQUEUE]],
	["complete the leased message with a foreign lease", [ENQUEUE, DEQUEUE]],
	["complete the leased message", [ENQUEUE, DEQUEUE]],
	["release the leased message", [ENQUEUE, DEQUEUE]],
	["extend the lease of the leased message", [ENQUEUE, DEQUEUE]],
]);

const openDatabases: DatabaseSync[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	syncBuiltinESMExports();
	for (const sqlite of openDatabases.splice(0)) sqlite.close();
});

function interaction(description: string): PactInteraction {
	const found = pact.interactions.find(
		(candidate) => candidate.description === description,
	);
	if (found === undefined)
		throw new Error(`missing interaction ${description}`);
	return found;
}

function queueActor() {
	const sqlite = new DatabaseSync(":memory:");
	openDatabases.push(sqlite);
	sqlite.exec(
		"CREATE TABLE IF NOT EXISTS hobo_queue_messages (idempotency_key TEXT PRIMARY KEY, message_id TEXT NOT NULL UNIQUE, body TEXT NOT NULL, available_at INTEGER NOT NULL, requested_available_at INTEGER, state TEXT NOT NULL, lease_id TEXT, lease_expires_at INTEGER, attempt INTEGER NOT NULL, completed_lease_id TEXT); CREATE TABLE IF NOT EXISTS hobo_queue_clock (id INTEGER PRIMARY KEY CHECK(id=1), observed_at INTEGER NOT NULL)",
	);
	const execute = async (query: string, ...args: unknown[]) =>
		// oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion
		sqlite.prepare(query).all(...(args as SQLInputValue[]));
	const transaction = async <T>(run: (tx: RawAccess) => Promise<T>) => {
		sqlite.exec("BEGIN IMMEDIATE");
		try {
			// oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion
			const value = await run({ execute } as RawAccess);
			sqlite.exec("COMMIT");
			return value;
		} catch (error) {
			sqlite.exec("ROLLBACK");
			throw error;
		}
	};
	// oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion
	const db = { execute, transaction } as RawAccess;
	const binding = createRivetQueueActor({
		actorName: "jobs",
		now: () => CLOCK_MS,
		authorize: () => true,
	});
	return (recorded: PactInteraction) => {
		const body =
			recorded.description === ENQUEUE ||
			recorded.description === "enqueue the same message under key again"
				? { ...Object(recorded.request.body), ...ENQUEUED_BODY }
				: recorded.request.body;
		return binding.handle(
			{ name: "jobs", key: ["tenant-a"], db },
			new Request(`https://queue.test${recorded.request.path}`, {
				method: recorded.request.method,
				headers: { ...recorded.request.headers },
				body: JSON.stringify(body),
			}),
		);
	};
}

describe("Rivet queue actor HTTP provider contract", () => {
	for (const recorded of pact.interactions) {
		it(recorded.description, async () => {
			vi.spyOn(crypto, "randomUUID").mockReturnValue(MINTED_ID);
			syncBuiltinESMExports();
			const send = queueActor();
			for (const before of preconditions.get(recorded.description) ?? [])
				expect((await send(interaction(before))).status).toBe(200);
			const response = await send(recorded);
			expect(response.status).toBe(recorded.response.status);
			for (const [name, value] of Object.entries(
				recorded.response.headers ?? {},
			))
				expect(response.headers.get(name)).toBe(value);
			expect(await response.json()).toEqual(recorded.response.body);
		});
	}
});
