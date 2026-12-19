import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { REPO_ROOT } from "./support/pins-support.ts";

function fakeInstaller(failures: number) {
	const dir = mkdtempSync(join(tmpdir(), "mise-install-retry-"));
	const counter = join(dir, "runs");
	writeFileSync(counter, "0");
	const script = join(dir, "install.sh");
	const body = [
		'n=$(cat "$HOBO_MISE_RETRY_COUNTER")',
		"n=$((n + 1))",
		'printf "%s\\n" "$n" > "$HOBO_MISE_RETRY_COUNTER"',
		`[ "$n" -gt ${failures} ]`,
		"",
	].join("\n");
	writeFileSync(script, body);
	return {
		url: pathToFileURL(script).href,
		sha256: createHash("sha256").update(body).digest("hex"),
		target: join(dir, "mise"),
		counter,
		cleanup: () => rmSync(dir, { recursive: true, force: true }),
		runs: () => Number(readFileSync(counter, "utf8")),
	};
}

function ensureInstalled(
	url: string,
	target: string,
	counter: string,
	attempts: number,
	sha256: string,
) {
	return spawnSync(
		"bash",
		["-c", `source scripts/lib/mise-path.sh && mise_ensure_installed`],
		{
			cwd: REPO_ROOT,
			encoding: "utf8",
			env: {
				PATH: "/usr/bin:/bin",
				HOME: dirname(target),
				MISE_INSTALL_PATH: target,
				HOBO_MISE_RETRY_COUNTER: counter,
				MISE_INSTALL_URL: url,
				MISE_INSTALL_SHA256: sha256,
				MISE_INSTALL_ATTEMPTS: String(attempts),
				MISE_INSTALL_RETRY_DELAY: "0",
			},
		},
	);
}

describe("mise install retry", () => {
	it("succeeds once a transient failure clears", () => {
		const installer = fakeInstaller(2);
		try {
			const result = ensureInstalled(
				installer.url,
				installer.target,
				installer.counter,
				4,
				installer.sha256,
			);
			assert.equal(result.status, 0, result.stderr);
			assert.equal(installer.runs(), 3);
			assert.match(result.stderr, /install attempt 2 failed/u);
		} finally {
			installer.cleanup();
		}
	});

	it("gives up after the configured attempts", () => {
		const installer = fakeInstaller(10);
		try {
			const result = ensureInstalled(
				installer.url,
				installer.target,
				installer.counter,
				3,
				installer.sha256,
			);
			assert.notEqual(result.status, 0);
			assert.equal(installer.runs(), 3);
			assert.match(result.stderr, /install failed after 3 attempts/u);
		} finally {
			installer.cleanup();
		}
	});

	it("refuses an installer whose digest does not match its pin", () => {
		const installer = fakeInstaller(0);
		try {
			const result = ensureInstalled(
				installer.url,
				installer.target,
				installer.counter,
				2,
				"0".repeat(64),
			);
			assert.notEqual(result.status, 0);
			assert.equal(installer.runs(), 0);
			assert.match(result.stderr, /install failed after 2 attempts/u);
		} finally {
			installer.cleanup();
		}
	});

	it("refuses an installer override without a digest", () => {
		const installer = fakeInstaller(0);
		try {
			const result = ensureInstalled(
				installer.url,
				installer.target,
				installer.counter,
				1,
				"",
			);
			assert.notEqual(result.status, 0);
			assert.equal(installer.runs(), 0);
			assert.match(result.stderr, /needs MISE_INSTALL_SHA256/u);
		} finally {
			installer.cleanup();
		}
	});

	it("downloads the pinned versioned installer and refuses other bytes", () => {
		const dir = mkdtempSync(join(tmpdir(), "mise-pinned-installer-"));
		try {
			const bin = join(dir, "bin");
			mkdirSync(bin);
			const ran = join(dir, "ran");
			const urls = join(dir, "urls");
			writeFileSync(
				join(bin, "curl"),
				`#!/bin/sh\nfor a; do last="$a"; done\nprintf '%s\\n' "$last" >> "${urls}"\nwhile [ "$1" != "-o" ]; do shift; done\nprintf 'touch "${ran}"\\n' > "$2"\n`,
				{ mode: 0o755 },
			);
			const version = readFileSync(
				join(
					REPO_ROOT,
					"packages/internal/providers/ci/gh-actions/deploy/ci-runner/mise-version.txt",
				),
				"utf8",
			).trim();
			const result = spawnSync(
				"bash",
				["-c", "source scripts/lib/mise-path.sh && mise_ensure_installed"],
				{
					cwd: REPO_ROOT,
					encoding: "utf8",
					env: {
						PATH: `${bin}:/usr/bin:/bin`,
						HOME: dir,
						MISE_INSTALL_PATH: join(dir, "mise"),
						MISE_INSTALL_ATTEMPTS: "1",
					},
				},
			);
			assert.notEqual(result.status, 0);
			assert.equal(
				readFileSync(urls, "utf8"),
				`https://mise.jdx.dev/v${version}/install.sh\n`,
			);
			assert.throws(() => readFileSync(ran));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("retries a tool install until the failed tools install", () => {
		const dir = mkdtempSync(join(tmpdir(), "mise-tools-retry-"));
		const counter = join(dir, "runs");
		writeFileSync(counter, "0");
		const fakeMise = join(dir, "mise");
		writeFileSync(
			fakeMise,
			[
				"#!/bin/sh",
				'n=$(cat "$HOBO_MISE_RETRY_COUNTER")',
				"n=$((n + 1))",
				'printf "%s\\n" "$n" > "$HOBO_MISE_RETRY_COUNTER"',
				'[ "$n" -gt 1 ]',
				"",
			].join("\n"),
			{ mode: 0o755 },
		);
		try {
			const run = (attempts: number) =>
				spawnSync(
					"bash",
					[
						"-c",
						"source scripts/lib/mise-path.sh && mise_install_tools_with_retry",
					],
					{
						cwd: REPO_ROOT,
						encoding: "utf8",
						env: {
							PATH: "/usr/bin:/bin",
							MISE_INSTALL_PATH: fakeMise,
							HOBO_MISE_RETRY_COUNTER: counter,
							MISE_TOOLS_INSTALL_ATTEMPTS: String(attempts),
							MISE_TOOLS_INSTALL_RETRY_DELAY: "0",
						},
					},
				);
			const recovered = run(3);
			assert.equal(recovered.status, 0, recovered.stderr);
			assert.equal(Number(readFileSync(counter, "utf8")), 2);
			assert.match(recovered.stderr, /tool install attempt 1 failed/u);
			writeFileSync(counter, "-5");
			const exhausted = run(2);
			assert.notEqual(exhausted.status, 0);
			assert.match(exhausted.stderr, /tool install failed after 2 attempts/u);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("installs project tools from the lockfile without the user's global config", () => {
		const dir = mkdtempSync(join(tmpdir(), "mise-project-tools-"));
		const log = join(dir, "calls");
		const fakeMise = join(dir, "mise");
		writeFileSync(
			fakeMise,
			[
				"#!/bin/sh",
				'printf "%s|%s\\n" "$*" "${MISE_GLOBAL_CONFIG_FILE-unset}" >> "$HOBO_MISE_CALLS"',
				"",
			].join("\n"),
			{ mode: 0o755 },
		);
		try {
			const result = spawnSync(
				"bash",
				[
					"-c",
					'source scripts/lib/mise-path.sh && mise_install_project_tools "$PWD" node',
				],
				{
					cwd: REPO_ROOT,
					encoding: "utf8",
					env: {
						PATH: "/usr/bin:/bin",
						MISE_INSTALL_PATH: fakeMise,
						HOBO_MISE_CALLS: log,
					},
				},
			);
			assert.equal(result.status, 0, result.stderr);
			const install = readFileSync(log, "utf8")
				.trim()
				.split("\n")
				.find((line) => line.startsWith("install "));
			assert.equal(install, "install --locked node|/dev/null/mise.toml");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
