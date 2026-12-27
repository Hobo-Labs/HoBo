import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, it } from "node:test";
import { clearOutdatedVitestCache } from "../dev/run-changed-tests.mts";

const repo = mkdtempSync(join(tmpdir(), "hobo-vitest-cache-"));
after(() => rmSync(repo, { recursive: true, force: true }));

it("clears the shared module cache only when the lockfile is newer", () => {
	const cache = join(repo, "node_modules", ".vitest-cache");
	const metadata = join(cache, "_metadata.json");
	const lockfile = join(repo, "pnpm-lock.yaml");
	mkdirSync(cache, { recursive: true });
	writeFileSync(metadata, "{}");
	writeFileSync(lockfile, "");

	utimesSync(metadata, 200, 200);
	utimesSync(lockfile, 100, 100);
	clearOutdatedVitestCache(repo);
	assert.equal(existsSync(metadata), true);

	utimesSync(lockfile, 300, 300);
	clearOutdatedVitestCache(repo);
	assert.equal(existsSync(cache), false);
	clearOutdatedVitestCache(repo);
});
