import { writeSync } from "node:fs";
import {
	createNodeSqliteDriver,
	SqliteJournal,
} from "@hobo/data-eventstore-sqlite";
import { defaultDbPath } from "../../src/eventstore/eventstore.js";
import { createManualClock } from "../../src/index.js";

const dataDir = process.argv[2];
if (!dataDir) {
	console.error("usage: append-crasher <dataDir>");
	process.exit(1);
}

const partialRows = Number(process.argv[3]);
const driver = createNodeSqliteDriver({ path: defaultDbPath(dataDir) });
let batch = 0;
const store = new SqliteJournal(
	{
		...driver,
		prepare(sql) {
			const statement = driver.prepare(sql);
			if (!/^INSERT INTO events\s*\(/i.test(sql.trim())) return statement;
			let rows = 0;
			return {
				...statement,
				run(...params) {
					const result = statement.run(...params);
					rows++;
					if (batch === 3 && rows === partialRows) {
						writeSync(1, `CRASH rows=${rows}\n`);
						process.kill(process.pid, "SIGKILL");
					}
					return result;
				},
			};
		},
	},
	{ clock: createManualClock() },
);
const streamId = "durability:crash";

while (batch < 4) {
	const correlationId = `batch-${batch}`;
	const result = await store.append(
		streamId,
		[
			{ type: "load.StepStarted", data: { batch, step: 1 } },
			{ type: "load.StepStarted", data: { batch, step: 2 } },
			{ type: "load.StepStarted", data: { batch, step: 3 } },
		],
		{
			expectedSeq: batch * 3,
			actor: { kind: "system", id: "append-crasher" },
			tenant: "durability-tenant",
			correlationId,
		},
	);
	const last = result.appended.at(-1);
	if (last) {
		writeSync(1, `ACKED seq=${last.seq}\n`);
	}
	batch += 1;
}
throw new Error("append crash window was never reached");
