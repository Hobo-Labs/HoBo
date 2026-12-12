import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "vitest";
import { CI_RUNNER_PLAYWRIGHT_CHROMIUM } from "../lib/ci-runner-contract.mts";
import {
	type CommandRunner,
	chromiumRuntimePackages,
	ensurePlaywrightHeadlessShellRuntimeLibraries,
	missingSharedLibraries,
	playwrightHeadlessShellInstallDir,
	playwrightHeadlessShellInstalled,
} from "../lib/playwright-headless-shell-install.mts";

describe("playwright headless shell install trust", () => {
	it("rejects cache trees that only carry INSTALLATION_COMPLETE", () => {
		const root = mkdtempSync(join(tmpdir(), "pw-cache-"));
		const installDir = playwrightHeadlessShellInstallDir(root);
		mkdirSync(installDir, { recursive: true });
		writeFileSync(join(installDir, "INSTALLATION_COMPLETE"), "1\n");
		assert.equal(playwrightHeadlessShellInstalled(root), false);
	});

	it("accepts a tree with a runnable headless-shell executable", () => {
		const root = mkdtempSync(join(tmpdir(), "pw-cache-"));
		const installDir = playwrightHeadlessShellInstallDir(root);
		const executable = join(
			installDir,
			"chrome-headless-shell-linux64",
			"chrome-headless-shell",
		);
		mkdirSync(join(installDir, "chrome-headless-shell-linux64"), {
			recursive: true,
		});
		writeFileSync(executable, "#!/bin/sh\nexit 0\n");
		chmodSync(executable, 0o755);
		writeFileSync(join(installDir, "INSTALLATION_COMPLETE"), "1\n");
		assert.equal(playwrightHeadlessShellInstalled(root), true);
		assert.equal(
			installDir.endsWith(
				`chromium_headless_shell-${CI_RUNNER_PLAYWRIGHT_CHROMIUM.revision}`,
			),
			true,
		);
	});
});

function fakeShellRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "pw-libs-"));
	const dir = join(
		playwrightHeadlessShellInstallDir(root),
		"chrome-headless-shell-linux64",
	);
	mkdirSync(dir, { recursive: true });
	const executable = join(dir, "chrome-headless-shell");
	writeFileSync(executable, "#!/bin/sh\nexit 0\n");
	chmodSync(executable, 0o755);
	return root;
}

const PACKAGES = [
	"tzdata",
	"# Chromium headless shell runtime libraries (list).",
	"libglib2.0-0",
	"libnss3",
	"",
].join("\n");

const LDD_MISSING = [
	"\tlibdl.so.2 => /lib/x86_64-linux-gnu/libdl.so.2 (0x1)",
	"\tlibglib-2.0.so.0 => not found",
	"\tlibnss3.so => not found",
].join("\n");

describe("chromium runtime libraries", () => {
	it("parses ldd not-found lines", () => {
		assert.deepEqual(missingSharedLibraries(LDD_MISSING), [
			"libglib-2.0.so.0",
			"libnss3.so",
		]);
	});

	it("reads only the Chromium section of the package list", () => {
		assert.deepEqual(chromiumRuntimePackages(PACKAGES), [
			"libglib2.0-0",
			"libnss3",
		]);
	});

	it("skips apt when nothing is missing", () => {
		const calls: string[] = [];
		const run: CommandRunner = (command) => {
			calls.push(command);
			return { status: 0, stdout: "", stderr: "" };
		};
		const repaired = ensurePlaywrightHeadlessShellRuntimeLibraries({
			browsersRoot: fakeShellRoot(),
			run,
			systemPackages: PACKAGES,
		});
		assert.deepEqual(repaired, []);
		assert.deepEqual(calls, ["ldd"]);
	});

	it("installs the listed packages through sudo and re-checks", () => {
		const calls: string[][] = [];
		let ldd = 0;
		const run: CommandRunner = (command, args) => {
			calls.push([command, ...args]);
			if (command === "ldd")
				return {
					status: 0,
					stdout: ldd++ === 0 ? LDD_MISSING : "",
					stderr: "",
				};
			return { status: 0, stdout: "", stderr: "" };
		};
		const repaired = ensurePlaywrightHeadlessShellRuntimeLibraries({
			browsersRoot: fakeShellRoot(),
			run,
			systemPackages: PACKAGES,
			isRoot: false,
		});
		assert.deepEqual(repaired, ["libglib-2.0.so.0", "libnss3.so"]);
		assert.deepEqual(
			calls.filter(([c]) => c === "sudo").map((c) => c.at(-1)),
			["-qq", "libnss3"],
		);
		assert.equal(calls.at(-1)?.[0], "ldd");
	});

	it("fails when libraries stay missing", () => {
		const run: CommandRunner = (command) => ({
			status: 0,
			stdout: command === "ldd" ? LDD_MISSING : "",
			stderr: "",
		});
		assert.throws(
			() =>
				ensurePlaywrightHeadlessShellRuntimeLibraries({
					browsersRoot: fakeShellRoot(),
					run,
					systemPackages: PACKAGES,
					isRoot: true,
				}),
			/still missing libglib-2\.0\.so\.0, libnss3\.so/,
		);
	});
});
