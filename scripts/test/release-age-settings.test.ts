import "../../test/setup/isolated-git-environment.ts";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { releaseAgeSettingFindings } from "../checks/release-age-settings.mts";

const SETTINGS = `packages:
  - "apps/*"
minimumReleaseAge: 10080
minimumReleaseAgeStrict: false
trustLockfile: true
`;

it("accepts the seven-day wait", () => {
	assert.deepEqual(releaseAgeSettingFindings(SETTINGS), []);
});

it("refuses a missing or changed setting", () => {
	assert.deepEqual(
		releaseAgeSettingFindings(
			SETTINGS.replace("10080", "1440").replace("trustLockfile: true\n", ""),
		),
		["minimumReleaseAge must be 10080", "trustLockfile must be true"],
	);
});

it("refuses the exclusions pnpm writes by itself", () => {
	const [finding, ...rest] = releaseAgeSettingFindings(
		`${SETTINGS}minimumReleaseAgeExclude:\n  - vite@8.4.5\n`,
	);
	assert.match(finding ?? "", /^minimumReleaseAgeExclude /u);
	assert.deepEqual(rest, []);
});

it("reads the staged settings in a commit, not the working copy", () => {
	const repo = mkdtempSync(join(tmpdir(), "release-age-"));
	try {
		const write = (file: string, text: string) =>
			writeFileSync(join(repo, file), text);
		const git = (...args: string[]) =>
			execFileSync("git", args, { cwd: repo, stdio: "ignore" });
		const check = () =>
			spawnSync(
				process.execPath,
				[
					join(import.meta.dirname, "../checks/technical-standards.ts"),
					"--staged",
				],
				{ cwd: repo, encoding: "utf8" },
			);
		git("init", "-q");
		write("package.json", '{ "devDependencies": { "typescript": "7.1.2" } }');
		write("pnpm-lock.yaml", "typescript@7.1.2:\n");
		write("AGENTS.md", "Protobuf, CUE, Parse, don't validate, PACT.\n");
		write("pnpm-workspace.yaml", SETTINGS);
		git("add", ".");
		const accepted = check();
		assert.equal(accepted.status, 0, accepted.stderr);
		write("pnpm-workspace.yaml", SETTINGS.replace("10080", "1440"));
		git("add", ".");
		write("pnpm-workspace.yaml", SETTINGS);
		const refused = check();
		assert.equal(refused.status, 1);
		assert.match(refused.stderr, /minimumReleaseAge must be 10080/u);
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
});
