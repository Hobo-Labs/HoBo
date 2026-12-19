import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
	type PactInteraction,
	parsePactDocument,
} from "@hobo/testing-contract-harness";
import type { RawAccess } from "rivetkit/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createRivetAsyncKvActor,
	migrateRivetAsyncKv,
} from "../../src/rivet-kv-runtime.js";

const PACT_PATH = fileURLToPath(
	new URL("../pacts/rivet-async-kv-actor-http.pact.json", import.meta.url),
);
const pact = parsePactDocument(
	JSON.parse(readFileSync(PACT_PATH, "utf8")),
	PACT_PATH,
);

const SATURATING_REQUESTS = 128;

function interaction(description: string): PactInteraction {
	const found = pact.interactions.find(
		(candidate) => candidate.description === description,
	);
	if (found === undefined)
		throw new Error(`missing interaction ${description}`);
	return found;
}

const preconditions = new Map([
	["get k after it was set", ["set k to one byte"]],
	["exists k after it was set", ["set k to one byte"]],
	["delete k", ["set k to one byte"]],
	["get greeting holds secret", ["set greeting to secret"]],
]);

const saturated = new Set([
	"get greeting while the actor is at capacity",
	"set key while the actor is at capacity",
]);

const open: DatabaseSync[] = [];
afterEach(() => {
	vi.useRealTimers();
	for (const sqlite of open.splice(0)) sqlite.close();
});

async function actor(digest: string, hold: boolean) {
	const sqlite = new DatabaseSync(":memory:");
	open.push(sqlite);
	const execute = async (query: string, ...args: SQLInputValue[]) =>
		sqlite.prepare(query).all(...args);
	const transaction = async <T>(run: (tx: RawAccess) => Promise<T>) => {
		sqlite.exec("BEGIN IMMEDIATE");
		try {
			// oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion
			const result = await run({ execute } as RawAccess);
			sqlite.exec("COMMIT");
			return result;
		} catch (error) {
			sqlite.exec("ROLLBACK");
			throw error;
		}
	};
	// oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion
	const db = { execute, transaction } as RawAccess;
	await migrateRivetAsyncKv(db);
	const actorName = digest.endsWith("a") ? "store" : "settings";
	const binding = createRivetAsyncKvActor({
		actorName,
		semanticDigest: digest,
		verifyIngress: () => true,
		authorize: ({ phase, key }) =>
			hold
				? new Promise<boolean>(() => {})
				: phase !== "operation" || key !== "private",
	});
	return (recorded: PactInteraction) =>
		binding.handle(
			{ name: actorName, key: ["tenant", "app"], db },
			new Request(`https://actor.test${recorded.request.path}`, {
				method: recorded.request.method,
				headers: { ...recorded.request.headers },
				body: JSON.stringify(recorded.request.body),
			}),
		);
}

describe("Rivet async key-value actor HTTP provider contract", () => {
	for (const recorded of pact.interactions) {
		it(recorded.description, async () => {
			const digest = String(
				recorded.request.headers?.["x-hobo-kv-semantic-digest"],
			);
			const isSaturated = saturated.has(recorded.description);
			if (isSaturated) vi.useFakeTimers();
			const send = await actor(digest, isSaturated);
			if (isSaturated) {
				const held = interaction("get greeting holds secret");
				for (let index = 0; index < SATURATING_REQUESTS; index++)
					void send(held);
			}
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
