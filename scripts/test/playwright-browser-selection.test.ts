import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { playwrightHeadlessShellExecutables } from "../lib/ci-runner-contract.mts";
import { selectPlaywrightBrowser } from "../lib/playwright-headless-shell-install.mts";

test("browser preflight installs on hosted and Boat runners", () => {
	const installed = () => true;
	assert.deepEqual(
		selectPlaywrightBrowser({ RUNNER_ENVIRONMENT: "github-hosted" }, installed),
		{ install: true },
	);
	assert.deepEqual(
		selectPlaywrightBrowser(
			{ RUNNER_ENVIRONMENT: "self-hosted", HOBO_CI_BOAT_DISPATCH: "true" },
			installed,
		),
		{ install: true },
	);
});

test("self-hosted runners reuse the configured pinned browser when present", () => {
	const checked: string[] = [];
	const select = (root: string) => {
		checked.push(root);
		return true;
	};
	assert.deepEqual(
		selectPlaywrightBrowser(
			{
				RUNNER_ENVIRONMENT: "self-hosted",
				PLAYWRIGHT_BROWSERS_PATH: "/runner/browser",
			},
			select,
		),
		{ install: false, browsersRoot: "/runner/browser" },
	);
	assert.deepEqual(checked, ["/runner/browser"]);
	assert.deepEqual(
		selectPlaywrightBrowser({ RUNNER_ENVIRONMENT: "self-hosted" }, select),
		{ install: false, browsersRoot: "/opt/pw-browsers" },
	);
});

test("self-hosted runners install the pinned browser when it is missing", () => {
	assert.deepEqual(
		selectPlaywrightBrowser({ RUNNER_ENVIRONMENT: "self-hosted" }, () => false),
		{ install: true },
	);
	assert.deepEqual(
		selectPlaywrightBrowser(
			{
				RUNNER_ENVIRONMENT: "self-hosted",
				PLAYWRIGHT_BROWSERS_PATH: "/stale/browser",
			},
			() => false,
		),
		{ install: true },
	);
	assert.throws(
		() =>
			selectPlaywrightBrowser(
				{ PLAYWRIGHT_BROWSERS_PATH: "/bad\npath" },
				() => true,
			),
		/invalid Playwright browsers path/u,
	);
});

test("only a usable executable for the pinned revision avoids installation", () => {
	const root = mkdtempSync(join(tmpdir(), "hobo-browser-select-"));
	try {
		const env = {
			RUNNER_ENVIRONMENT: "self-hosted",
			PLAYWRIGHT_BROWSERS_PATH: root,
		};
		const executable = playwrightHeadlessShellExecutables(root)[0];
		assert.ok(executable);
		mkdirSync(dirname(executable), { recursive: true });
		writeFileSync(executable, "test");
		chmodSync(executable, 0o600);
		assert.deepEqual(selectPlaywrightBrowser(env), { install: true });
		chmodSync(executable, 0o700);
		assert.deepEqual(selectPlaywrightBrowser(env), {
			install: false,
			browsersRoot: root,
		});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("the action receives the fallback decision and the reusable browser path", () => {
	const root = mkdtempSync(join(tmpdir(), "hobo-browser-action-"));
	try {
		const output = join(root, "output");
		const githubEnv = join(root, "env");
		const browsers = join(root, "browsers");
		const executable = playwrightHeadlessShellExecutables(browsers)[0];
		assert.ok(executable);
		const run = () =>
			spawnSync(
				process.execPath,
				[
					"--experimental-strip-types",
					fileURLToPath(
						new URL("../ci/select-playwright-browser.mts", import.meta.url),
					),
				],
				{
					encoding: "utf8",
					env: {
						...process.env,
						RUNNER_ENVIRONMENT: "self-hosted",
						HOBO_CI_BOAT_DISPATCH: "false",
						PLAYWRIGHT_BROWSERS_PATH: browsers,
						GITHUB_OUTPUT: output,
						GITHUB_ENV: githubEnv,
					},
				},
			);
		assert.equal(run().status, 0);
		assert.equal(readFileSync(output, "utf8"), "install=true\n");
		mkdirSync(dirname(executable), { recursive: true });
		writeFileSync(executable, "test", { mode: 0o700 });
		writeFileSync(output, "");
		assert.equal(run().status, 0);
		assert.equal(readFileSync(output, "utf8"), "install=false\n");
		assert.equal(
			readFileSync(githubEnv, "utf8"),
			`PLAYWRIGHT_BROWSERS_PATH=${browsers}\n`,
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
