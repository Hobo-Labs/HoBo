import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { startLiveServer } from "./support/live-server.mts";

test("live servers started together each keep a port of their own", async () => {
	const roots = Array.from({ length: 12 }, () =>
		mkdtempSync(join(tmpdir(), "hobo-live-port-")),
	);
	const starts = await Promise.allSettled(roots.map(startLiveServer));
	const servers = starts.flatMap((start) =>
		start.status === "fulfilled" ? [start.value] : [],
	);
	try {
		assert.deepEqual(
			starts.flatMap((start) =>
				start.status === "rejected" ? [String(start.reason)] : [],
			),
			[],
		);
		assert.equal(new Set(servers.map(({ info }) => info.port)).size, 12);
	} finally {
		await Promise.all(servers.map(({ stop }) => stop()));
		for (const root of roots) rmSync(root, { recursive: true, force: true });
	}
});

test("a live server that exits before it is ready reports its own error", async () => {
	const root = mkdtempSync(join(tmpdir(), "hobo-live-exit-"));
	const first = await startLiveServer(root);
	try {
		await assert.rejects(
			startLiveServer(root),
			/exited \(1\)[\s\S]*already running on port/u,
		);
	} finally {
		await first.stop();
		rmSync(root, { recursive: true, force: true });
	}
});

test("a background launch cannot report another server as its own", async () => {
	const root = mkdtempSync(join(tmpdir(), "hobo-live-background-"));
	const first = await startLiveServer(root);
	try {
		const result = spawnSync(
			process.execPath,
			[
				resolve(".agents/skills/impeccable/scripts/live-server.mjs"),
				"--background",
			],
			{ cwd: root, encoding: "utf8", timeout: 15000 },
		);
		assert.equal(result.status, 1);
		assert.match(result.stderr, /exited .* before it was ready/u);
		assert.equal(result.stdout, "");
	} finally {
		await first.stop();
		rmSync(root, { recursive: true, force: true });
	}
});
