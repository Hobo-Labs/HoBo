import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import { AgentEventSchema } from "../../dist/_generated/agent_pb.js";
import { createSqliteJournal } from "../../dist/sqlite-journal.js";

const report = (...values: (string | number | undefined)[]) =>
	process.stdout.write(`${JSON.stringify(values)}\n`);
const type = "ci.agent.ResolutionSettled";
const at = (i: number) => new Date(1770000000000 + i * 1000).toISOString();
const root = mkdtempSync(join(tmpdir(), "hobo-window-"));
const path = join(root, "journal.db");
const journal = createSqliteJournal(path);
const repository = "org/repo";
const n = 20000;
try {
	const start = performance.now();
	for (let i = 0; i < n; i++)
		await journal.append(
			create(AgentEventSchema, {
				id: String(i),
				type,
				at: at(i),
				repository,
				resolution: {
					key: `k${i}`,
					repository,
					number: 7,
					usage: { inputTokens: 100n, outputTokens: 10n },
				},
			}),
		);
	report("append", performance.now() - start);

	for (const [name, fn, count] of [
		["sum", () => journal.tokensSince(at(n - 100)), 11000],
		["full", () => journal.tokensSince(at(0)), n * 110],
		[
			"recent",
			async () => (await journal.recent(repository, type, at(n - 100))).length,
			100,
		],
		[
			"latest",
			async () => Number((await journal.latest(repository, type))?.id),
			n - 1,
		],
		["has", async () => Number(await journal.has("k50")), 1],
	] as const) {
		const times = [];
		for (let i = 0; i < 55; i++) {
			const t = performance.now();
			const result = await fn();
			const ms = performance.now() - t;
			assert.equal(result, count);
			if (i >= 5) times.push(ms);
		}
		times.sort((a, b) => a - b);
		report(name, times[24], times[47]);
	}
} finally {
	journal.close();
	report("bytes", statSync(path).size);
	rmSync(root, { recursive: true });
}
