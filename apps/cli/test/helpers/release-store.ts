import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntimeLocalEventStore } from "@hobo/runtime-local";
import { onTestFinished } from "vitest";

export function releaseStore() {
	const dataDir = mkdtempSync(join(tmpdir(), "hobo-release-"));
	const store = createRuntimeLocalEventStore({ dataDir });
	onTestFinished(() => {
		store.close();
		rmSync(dataDir, { recursive: true, force: true });
	});
	return store;
}
