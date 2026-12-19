import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { migrateDurableTopicJournal } from "@hobo/runtime-core/durable-topic-journal";
import { parsePactDocument } from "@hobo/testing-contract-harness";
import type { RawAccess } from "rivetkit/db";
import { afterEach, describe, expect, it } from "vitest";
import { createRivetDurableTopicActor } from "../src/durable-topic-actor.js";

const PACT_PATH = fileURLToPath(
	new URL("../contracts/durable-topic-actor-http.pact.json", import.meta.url),
);
const pact = parsePactDocument(
	JSON.parse(readFileSync(PACT_PATH, "utf8")),
	PACT_PATH,
);

const openDatabases: DatabaseSync[] = [];
afterEach(() => {
	for (const sqlite of openDatabases.splice(0)) sqlite.close();
});

async function topicActor() {
	const sqlite = new DatabaseSync(":memory:");
	openDatabases.push(sqlite);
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
	await migrateDurableTopicJournal(db);
	const actor = createRivetDurableTopicActor({
		actorName: "hoboMessaging",
		semanticDigest: `sha256:${"a".repeat(64)}`,
		now: () => 1000,
		resolveScope: () => ({ tenant: "tenant", instance: "orders" }),
		authorize: ({ headers }) => headers.get("x-hobo-proof") === "signed",
		verifyIngress: () => true,
	});
	return { actor, db };
}

describe("Rivet durable topic actor HTTP provider contract", () => {
	for (const recorded of pact.interactions) {
		it(recorded.description, async () => {
			const { actor, db } = await topicActor();
			const response = await actor.handle(
				{ name: "hoboMessaging", key: ["tenant", "orders"], db },
				new Request(`https://actor.test${recorded.request.path}`, {
					method: recorded.request.method,
					headers: { ...recorded.request.headers },
					body: JSON.stringify(recorded.request.body),
				}),
			);
			expect(response.status).toBe(recorded.response.status);
			for (const [name, value] of Object.entries(
				recorded.response.headers ?? {},
			))
				expect(response.headers.get(name)).toBe(value);
			expect(await response.text()).toBe(
				JSON.stringify(recorded.response.body),
			);
		});
	}
});
