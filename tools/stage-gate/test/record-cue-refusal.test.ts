import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const POSIX = process.platform !== "win32";

const scratch = mkdtempSync(join(tmpdir(), "hobo-cue-refusal-"));
afterAll(() => {
	rmSync(scratch, { recursive: true, force: true });
});

describe.runIf(POSIX)("record-cue.test.ts with a cue it refuses", () => {
	it("fails before it makes its scratch dir, so it leaves nothing in the temp dir", () => {
		const temp = join(scratch, "tmp");
		mkdirSync(temp);
		const vitest = join(
			dirname(createRequire(import.meta.url).resolve("vitest/package.json")),
			"vitest.mjs",
		);
		const env = Object.fromEntries(
			Object.entries(process.env).filter(([key]) => !key.startsWith("VITEST")),
		);
		const run = spawnSync(
			process.execPath,
			[vitest, "run", "test/record-cue.test.ts", "--no-isolate"],
			{
				cwd: PACKAGE_DIR,
				env: {
					...env,
					HOBO_CUE_BIN: join(scratch, "no-such-cue"),
					TMPDIR: temp,
				},
				encoding: "utf8",
				timeout: 60_000,
			},
		);
		expect(`${run.stdout}${run.stderr}`).toContain("which does not exist");
		expect(run.status).not.toBe(0);
		expect(
			readdirSync(temp).filter((name) => name.startsWith("hobo-record-cue-")),
		).toEqual([]);
	}, 60_000);
});
