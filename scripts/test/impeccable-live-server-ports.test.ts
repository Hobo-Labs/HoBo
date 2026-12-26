import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { text } from "node:stream/consumers";
import { test } from "node:test";

const servers = [
	".agents/skills/impeccable/scripts/live-server.mjs",
	".claude/skills/impeccable/scripts/live-server.mjs",
	".cursor/skills/impeccable/scripts/live-server.mjs",
	".github/skills/impeccable/scripts/live-server.mjs",
].flatMap((script) => [resolve(script), resolve(script)]);

test("live servers started together each listen on a port of their own", {
	timeout: 60000,
}, async () => {
	const root = mkdtempSync(join(tmpdir(), "hobo-live-ports-"));
	const started = servers.map((script) =>
		spawn(process.execPath, [script], {
			cwd: mkdtempSync(join(root, "project-")),
			stdio: ["ignore", "pipe", "pipe"],
		}),
	);
	try {
		const ports = await Promise.all(
			started.map(async (child) => {
				const errors = text(child.stderr);
				let output = "";
				for await (const chunk of child.stdout) {
					output += chunk;
					const port = /running on http:\/\/localhost:(\d+)/u.exec(output)?.[1];
					if (port) return port;
				}
				throw new Error(`a live server stopped: ${await errors}`);
			}),
		);
		assert.equal(new Set(ports).size, servers.length);
	} finally {
		await Promise.all(
			started.map(async (child) => {
				if (child.exitCode !== null || child.signalCode !== null) return;
				const exited = once(child, "exit");
				child.kill("SIGKILL");
				await exited;
			}),
		);
		rmSync(root, { recursive: true, force: true });
	}
});
