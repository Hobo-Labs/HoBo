import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createActorLocalJournal, createRivetActorHost } from "../src/index.js";

const TS_SOURCE_LOADER = createRequire(import.meta.url).resolve(
	"@hobo/testing-contract-harness/ts-source-loader",
);
let directory: string;
beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "hobo-rivet-contention-"));
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

function start(fixture: string, args: string[], execArgv: string[] = []) {
	const module = fileURLToPath(
		new URL(`./fixtures/${fixture}`, import.meta.url),
	);
	const child = spawn(
		process.execPath,
		["--no-warnings", ...execArgv, module, ...args],
		{ stdio: ["pipe", "pipe", "inherit"] },
	);
	return { child, exited: once(child, "exit") };
}

it("checks expiry after it has waited for another process's write", async () => {
	const path = join(directory, "actors.sqlite");
	const journal = createActorLocalJournal(path);
	const host = createRivetActorHost({ journal, leaseTtlMs: 500 });
	const lease = host.acquire("Cart/1", { holderId: "a" });
	const { child, exited } = start("hold-write-lock.mjs", [path, "900"]);
	await once(child.stdout, "data");
	const state = host.state("Cart/1", { initialState: 0, fold: () => 0 });
	expect(() => state.append(lease, { type: "late" })).toThrow(/stale/u);
	await exited;
	expect(state.read().seq).toBe(0);
	journal.close();
});

it("lets processes create one journal file at the same moment", async () => {
	const execArgv = [
		"--experimental-transform-types",
		"--import",
		TS_SOURCE_LOADER,
	];
	for (let round = 0; round < 5; round++) {
		const path = join(directory, `actors-${round}.sqlite`);
		const openers = Array.from({ length: 4 }, () =>
			start("open-journal-at.ts", [path], execArgv),
		);
		await Promise.all(openers.map(({ child }) => once(child.stdout, "data")));
		for (const { child } of openers) child.stdin.write("go\n");
		const exits = await Promise.all(openers.map(({ exited }) => exited));
		expect(exits.map(([code]) => code)).toEqual([0, 0, 0, 0]);
	}
}, 60_000);
