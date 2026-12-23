import "../../test/setup/isolated-git-environment.ts";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	runToolDoctors,
	TOOL_DOCTORS,
	type ToolDoctorRunner,
	toolDoctorsSince,
} from "../checks/tool-doctors.mts";

function runnerFor(
	outputs: Record<string, { status: number | null; output: string }>,
): ToolDoctorRunner {
	return (command, args) =>
		outputs[[command, ...args].join(" ")] ?? { status: null, output: "" };
}

const CLEAN = {
	"pnpm doctor": { status: 0, output: "" },
	"pnpm exec biome migrate --colors=off": {
		status: 0,
		output:
			"configuration ━━━\n\n  i Migration results:\n  - /repo/biome.json: no migration needed.\n",
	},
	"sh -c git ls-files -z '*.cue' | xargs -0 cue fmt --check": {
		status: 0,
		output: "",
	},
};

describe("tool doctors", () => {
	it("passes when every doctor is clean", () => {
		assert.deepEqual(runToolDoctors(TOOL_DOCTORS, runnerFor(CLEAN)), [
			{ name: "pnpm doctor", problems: [] },
			{ name: "biome migrate", problems: [] },
			{ name: "cue fmt", problems: [] },
		]);
	});

	it("reports a Biome configuration that needs migrating although biome exits 0", () => {
		const outcomes = runToolDoctors(
			TOOL_DOCTORS,
			runnerFor({
				...CLEAN,
				"pnpm exec biome migrate --colors=off": {
					status: 0,
					output:
						"/repo/biome.json migrate ━━━━━━━━\n\n  i Configuration file can be updated.\n",
				},
			}),
		);
		assert.deepEqual(outcomes[1], {
			name: "biome migrate",
			problems: [
				"/repo/biome.json migrate",
				"i Configuration file can be updated.",
			],
		});
	});

	it("reports what pnpm doctor printed when it fails", () => {
		const outcomes = runToolDoctors(
			TOOL_DOCTORS,
			runnerFor({
				...CLEAN,
				"pnpm doctor": {
					status: 1,
					output: "\nWARN  global bin dir is not in PATH\n",
				},
			}),
		);
		assert.deepEqual(outcomes[0], {
			name: "pnpm doctor",
			problems: ["WARN  global bin dir is not in PATH"],
		});
	});

	it("names each CUE file that cue fmt would change", () => {
		const outcomes = runToolDoctors(
			TOOL_DOCTORS,
			runnerFor({
				...CLEAN,
				"sh -c git ls-files -z '*.cue' | xargs -0 cue fmt --check": {
					status: 1,
					output: "schemas/a.cue\nschemas/b.cue\n",
				},
			}),
		);
		assert.deepEqual(outcomes[2], {
			name: "cue fmt",
			problems: ["schemas/a.cue needs cue fmt", "schemas/b.cue needs cue fmt"],
		});
	});

	it("checks only the CUE files a change touched when given its base", () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-tool-doctors-"));
		const git = (...args: string[]) =>
			execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
		const commit = (file: string, text: string) => {
			writeFileSync(join(dir, file), text);
			git("add", "--all");
			git(
				"-c",
				"user.name=lane",
				"-c",
				"user.email=lane@localhost",
				"commit",
				"--quiet",
				"-m",
				file,
			);
			return git("rev-parse", "HEAD");
		};
		const cueProblems = (base: string) => {
			const doctor = toolDoctorsSince(base).find(
				({ name }) => name === "cue fmt",
			);
			assert.ok(doctor);
			const run = spawnSync(doctor.command, [...doctor.args], {
				cwd: dir,
				encoding: "utf8",
			});
			return doctor.problems(`${run.stdout}\n${run.stderr}`, run.status);
		};
		try {
			git("init", "--quiet", "--initial-branch=main");
			const old = commit("old.cue", "a:    1\n");
			const clean = commit("notes.md", "text\n");
			assert.deepEqual(cueProblems(old), []);
			commit("new.cue", "b:    1\n");
			assert.deepEqual(cueProblems(clean), ["new.cue needs cue fmt"]);
			assert.notDeepEqual(cueProblems("missing-base"), []);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("fails a doctor that could not start", () => {
		const outcomes = runToolDoctors(TOOL_DOCTORS, runnerFor({}));
		assert.deepEqual(outcomes[0], {
			name: "pnpm doctor",
			problems: ["pnpm doctor could not run"],
		});
	});
});
