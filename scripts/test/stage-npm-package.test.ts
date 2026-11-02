import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
	assertTagMatches,
	collectExternalDeps,
	collectWorkspaceDirs,
} from "../release/stage-npm-package.mts";

function pkg(
	dir: string,
	manifest: {
		name: string;
		version: string;
		dependencies?: Record<string, string>;
	},
): void {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "package.json"), JSON.stringify(manifest));
}

function link(from: string, name: string, to: string): void {
	const at = join(from, "node_modules", name);
	mkdirSync(join(at, ".."), { recursive: true });
	symlinkSync(to, at);
}

describe("stage-npm-package", () => {
	it("accepts a matching tag and refuses a mismatched one", () => {
		assertTagMatches("cli-v1.2.3", "cli", "1.2.3");
		assertTagMatches(undefined, "cli", "1.2.3");
		assert.throws(
			() => assertTagMatches("cli-v1.2.4", "cli", "1.2.3"),
			/does not match/,
		);
		assert.throws(
			() => assertTagMatches("pwa-v1.2.3", "cli", "1.2.3"),
			/does not match/,
		);
	});

	it("bundles workspace deps transitively and hoists their third-party deps", () => {
		const root = mkdtempSync(join(tmpdir(), "stage-"));
		const app = join(root, "app");
		const a = join(root, "a");
		const b = join(root, "b");
		pkg(app, {
			name: "@hobo/app",
			version: "1.0.0",
			dependencies: { "@hobo/a": "workspace:*", zod: "4.0.0" },
		});
		pkg(a, {
			name: "@hobo/a",
			version: "0.1.0",
			dependencies: { "@hobo/b": "workspace:*", yaml: "^2.0.0" },
		});
		pkg(b, {
			name: "@hobo/b",
			version: "0.2.0",
			dependencies: { zod: "3.0.0", pg: "8.0.0" },
		});
		link(app, "@hobo/a", a);
		link(a, "@hobo/b", b);
		assert.deepEqual([...collectWorkspaceDirs(app).keys()].sort(), [
			"@hobo/a",
			"@hobo/b",
		]);
		assert.deepEqual(Object.fromEntries(collectExternalDeps(app)), {
			zod: "4.0.0",
			yaml: "^2.0.0",
			pg: "8.0.0",
		});
	});

	it("fails loudly when a workspace dep is not linked", () => {
		const root = mkdtempSync(join(tmpdir(), "stage-"));
		pkg(root, {
			name: "@hobo/app",
			version: "1.0.0",
			dependencies: { "@hobo/missing": "workspace:*" },
		});
		assert.throws(() => collectWorkspaceDirs(root), /not linked/);
	});
});
