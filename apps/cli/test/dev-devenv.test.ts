import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const entry = fileURLToPath(new URL("../dist/bin/hobo.js", import.meta.url));

describe.skipIf(process.platform === "win32")("hobo dev devenv opt-in", () => {
	let project: string;
	let bin: string;

	beforeEach(() => {
		project = mkdtempSync(join(tmpdir(), "hobo-devenv-"));
		bin = join(project, "bin");
		mkdirSync(bin);
	});

	afterEach(() => rmSync(project, { recursive: true, force: true }));

	function invocation() {
		return {
			cwd: project,
			env: {
				...process.env,
				PATH: bin,
				HOBO_HOME: join(project, "hobo"),
				HOBO_CREDENTIALS: "",
			},
		};
	}

	function run(...args: string[]) {
		return spawnSync(process.execPath, [entry, "dev", ...args], {
			...invocation(),
			encoding: "utf8",
			timeout: 30_000,
		});
	}

	function configure(shell?: string) {
		writeFileSync(join(project, "devenv.nix"), "{}");
		if (shell !== undefined)
			writeFileSync(join(bin, "devenv"), `#!/bin/sh\n${shell}\n`, {
				mode: 0o700,
			});
	}

	it("uses the requested profile and re-enters hobo with devenv disabled", () => {
		configure('printf \'%s\\n\' "$PWD" "$@"; exit 17');
		const result = run("--devenv", "--devenv-profile", "pg", "--once");
		expect(result.status).toBe(17);
		expect(result.stdout.trim().split("\n")).toEqual([
			project,
			"--profile",
			"pg",
			"shell",
			"--",
			process.execPath,
			entry,
			"dev",
			"--devenv",
			"--devenv-profile",
			"pg",
			"--once",
			"--no-devenv",
			"--cwd",
			project,
		]);
	}, 60_000);

	it("requires both project configuration and a devenv executable on opt-in", () => {
		const missingConfig = run("--devenv");
		expect(missingConfig.error).toBeUndefined();
		expect(missingConfig.status).toBe(1);
		expect(missingConfig.stderr).toContain("no devenv.nix");
		configure();
		const missingExecutable = run("--devenv");
		expect(missingExecutable.error).toBeUndefined();
		expect(missingExecutable.status).toBe(1);
		expect(missingExecutable.stderr).toContain("devenv was not found on PATH");
		const help = run("--help", "--devenv");
		expect(help.error).toBeUndefined();
		expect(help.status).toBe(0);
	}, 100_000);

	it("does not start a shell when the caller opts out", () => {
		configure("printf 'unexpected devenv run\\n'; exit 17");
		const result = run("--devenv", "--no-devenv", "--once", "--json");
		expect(result.status).not.toBe(17);
		expect(result.stdout).not.toContain("unexpected devenv run");
	}, 60_000);

	it("forwards cancellation and returns the signal exit status", async () => {
		configure(
			"trap 'exit 0' INT; printf 'ready\\n'; while :; do /bin/sleep 0.1; done",
		);
		const child = spawn(
			process.execPath,
			[entry, "dev", "--devenv"],
			invocation(),
		);
		const code = await new Promise<number | null>((resolve, reject) => {
			const startGuard = setTimeout(() => {
				child.kill("SIGTERM");
				reject(new Error("devenv shell did not start"));
			}, 240_000);
			child.on("error", reject);
			child.stdout.once("data", () => {
				clearTimeout(startGuard);
				const exitGuard = setTimeout(() => {
					child.kill("SIGTERM");
					reject(new Error("devenv shell did not exit after SIGINT"));
				}, 45_000);
				child.once("close", () => clearTimeout(exitGuard));
				child.kill("SIGINT");
			});
			child.once("close", (status) => {
				clearTimeout(startGuard);
				resolve(status);
			});
		});
		expect(code).toBe(130);
	}, 300_000);
});
