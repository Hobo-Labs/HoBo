import type { AppendOptions } from "@hobo/core";
import { describe, expect, it } from "vitest";
import {
	createMemoryNodeSqliteDriver,
	SqliteJournal,
} from "../../src/index.js";
import pact from "../journal-boundary.pact.json" with { type: "json" };

const EVENT = [{ type: "state.Prepared", data: {} }];
const OPTIONS: AppendOptions = {
	expectedSeq: 0,
	actor: { kind: "system", id: "state" },
	tenant: "t1",
};

const PROVIDER_STATES = new Map<
	string,
	(journal: SqliteJournal) => Promise<void>
>([
	["the journal is empty", async () => {}],
	[
		"order:1 holds one event",
		async (journal) => {
			await journal.append("order:1", EVENT, OPTIONS);
		},
	],
	[
		"actor:a holds one event appended under fence token 5",
		async (journal) => {
			await journal.append("actor:a", EVENT, { ...OPTIONS, fenceToken: 5n });
		},
	],
]);

type RecordedRequest = (typeof pact.interactions)[number]["request"];

function appendOptions({ options }: RecordedRequest): AppendOptions {
	const { fenceToken, actor, ...recorded } = options;
	const parsed: AppendOptions = {
		...recorded,
		actor: { kind: "system", id: actor.id },
	};
	if (fenceToken !== undefined) parsed.fenceToken = BigInt(fenceToken);
	return parsed;
}

async function answer(journal: SqliteJournal, request: RecordedRequest) {
	try {
		const result = await journal.append(
			request.streamId,
			request.events,
			appendOptions(request),
		);
		return {
			appended: result.appended.length,
			firstPosition: String(result.firstPosition),
			lastPosition: String(result.lastPosition),
		};
	} catch (error) {
		return { error };
	}
}

describe("journal boundary pact against SqliteJournal", () => {
	it.each(pact.interactions)("$description", async (interaction) => {
		const prepare = PROVIDER_STATES.get(interaction.providerState);
		if (!prepare)
			throw new Error(`unknown provider state: ${interaction.providerState}`);
		expect(interaction.request.method).toBe("append");
		const journal = new SqliteJournal(createMemoryNodeSqliteDriver(), {
			nativePragmas: false,
			clock: { now: () => "2026-07-27T00:00:00.000Z" },
		});
		try {
			await prepare(journal);
			expect(await answer(journal, interaction.request)).toMatchObject(
				interaction.response,
			);
		} finally {
			journal.close();
		}
	});
});
