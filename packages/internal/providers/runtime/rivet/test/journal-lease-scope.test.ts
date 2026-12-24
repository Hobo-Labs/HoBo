import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installSqliteProvider, sqliteProvider } from "@hobo/core/sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
	createActorLocalJournal,
	createRivetActorHost,
	createRivetDistributedJournalActor,
} from "../src/index.js";

const provider = sqliteProvider();
let directory: string;
beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "hobo-rivet-scope-"));
});
afterEach(() => {
	installSqliteProvider(provider);
	rmSync(directory, { recursive: true, force: true });
});

function scopeOf(path?: string) {
	const journal = createActorLocalJournal(path);
	const { leaseScope } = createRivetActorHost({ journal });
	journal.close();
	return leaseScope;
}

it("reaches the machine only through a journal file", () => {
	expect(scopeOf(join(directory, "actors.sqlite"))).toBe("machine");
	expect(scopeOf()).toBe("process");
	expect(scopeOf("")).toBe("process");
	expect(scopeOf("file:actors?mode=memory&cache=shared")).toBe("process");
});

it("reaches one process when the provider keeps files in memory", () => {
	installSqliteProvider({ ...provider, storage: "memory" });
	expect(scopeOf(join(directory, "actors.sqlite"))).toBe("process");
});

it.each([0, -1, 1.5, Number.NaN, 3_600_001])(
	"refuses a distributed lease of %s ms",
	(leaseMs) => {
		expect(() =>
			createRivetDistributedJournalActor(
				() => {
					throw new Error("unused");
				},
				{ leaseMs },
			),
		).toThrow(RangeError);
	},
);
