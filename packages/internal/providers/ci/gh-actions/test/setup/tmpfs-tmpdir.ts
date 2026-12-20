import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { environmentOverlay } from "@hobo/core/scoped-overlay";

export default function setup(): (() => void) | undefined {
	if (process.env.HOBO_CI_TEST_TMPFS === "0") return;
	const directory = mkdtempSync(join(tmpdir(), "hobo-ci-gh-actions-test-"));
	const environment = environmentOverlay().open({ TMPDIR: directory });
	return () => {
		environment.close();
		rmSync(directory, { recursive: true, force: true });
	};
}
