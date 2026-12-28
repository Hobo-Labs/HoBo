import "../../test/setup/isolated-git-environment.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { pruneStrayWorkspacePackages } from "../ci/prune-stray-workspace-packages.mts";

const FLAT_LAYOUT =
	'packages:\n  - "packages/*"\n  - "packages/internal/providers/*"\n';
const FAMILY_LAYOUT =
	'packages:\n  - "packages/internal/*/*"\n  - "packages/internal/providers/*/*"\n  - "apps/*"\n  - "tools/*"\n';

const gitEnvironment = Object.fromEntries(
	Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
);

function withWorkspace(layout: string, run: (root: string) => void): void {
	const root = mkdtempSync(join(tmpdir(), "hobo-prune-packages-"));
	try {
		writeFileSync(join(root, "pnpm-workspace.yaml"), layout);
		run(root);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

function writeFile(root: string, path: string, contents: string): string {
	const absolute = join(root, path);
	mkdirSync(join(absolute, ".."), { recursive: true });
	writeFileSync(absolute, contents);
	return absolute;
}

describe("pruneStrayWorkspacePackages", () => {
	it("clears generated remnants of retired layouts without touching local work", () => {
		withWorkspace(
			FAMILY_LAYOUT +
				'  - "apps/ci"\n  - "apps/ci/platform"\n  - "examples/*"\n',
			(root) => {
				writeFile(root, "examples/retired/node_modules/.keep", "");
				writeFile(root, "packages/old/dist/index.js", "built");
				writeFile(root, "packages/providers/old/node_modules/.keep", "");
				const readme = writeFile(root, "apps/draft/README.md", "local");
				writeFile(root, "apps/draft/dist/index.js", "built");
				const nested = writeFile(
					root,
					"apps/ci/platform/src/index.ts",
					"local",
				);
				const file = writeFile(root, "other/ci/app/dist/index.js", "local");
				symlinkSync(
					join(root, "other"),
					join(root, "packages/internal"),
					"junction",
				);
				assert.deepEqual(pruneStrayWorkspacePackages(root).sort(), [
					join(root, "examples/retired"),
					join(root, "packages/old"),
					join(root, "packages/providers"),
				]);
				assert.ok(existsSync(readme));
				assert.ok(existsSync(nested));
				assert.ok(existsSync(file));
				assert.deepEqual(pruneStrayWorkspacePackages(root), []);
			},
		);
	});

	it("keeps a real package directory", () => {
		withWorkspace(FLAT_LAYOUT, (root) => {
			writeFile(root, "packages/internal/core/package.json", "{}\n");
			const removed = pruneStrayWorkspacePackages(root);
			assert.deepEqual(removed, []);
		});
	});

	it("keeps every container a workspace glob names and prunes strays inside it", () => {
		withWorkspace(FLAT_LAYOUT, (root) => {
			writeFile(
				root,
				"packages/internal/providers/provider-aws/package.json",
				"{}\n",
			);
			writeFile(
				root,
				"packages/internal/providers/provider-gone/dist/a.js",
				"\n",
			);
			const removed = pruneStrayWorkspacePackages(root);
			assert.deepEqual(removed, [
				join(root, "packages", "internal", "providers", "provider-gone"),
			]);
			assert.ok(
				existsSync(
					join(root, "packages", "internal", "providers", "provider-aws"),
				),
			);
		});
	});

	it("keeps family directories of a packages/<family>/<member> layout", () => {
		withWorkspace(FAMILY_LAYOUT, (root) => {
			writeFile(root, "packages/internal/ci/core/package.json", "{}\n");
			writeFile(
				root,
				"packages/internal/providers/ci/vercel/package.json",
				"{}\n",
			);
			writeFile(
				root,
				"packages/internal/providers/ci/ado/node_modules/.keep",
				"\n",
			);
			writeFile(root, "apps/cli/package.json", "{}\n");
			writeFile(root, "apps/retired/dist/index.js", "\n");
			const removed = pruneStrayWorkspacePackages(root).sort();
			assert.deepEqual(removed, [
				join(root, "apps", "retired"),
				join(root, "packages", "internal", "providers", "ci", "ado"),
			]);
			assert.ok(existsSync(join(root, "packages", "internal", "ci", "core")));
			assert.ok(
				existsSync(
					join(root, "packages", "internal", "providers", "ci", "vercel"),
				),
			);
		});
	});

	it("never removes a tracked directory that is not a package", () => {
		withWorkspace(FAMILY_LAYOUT, (root) => {
			writeFile(root, "tools/pins/siblings.json", "{}\n");
			writeFile(root, "tools/stale/dist/index.js", "\n");
			execFileSync("git", ["init", "--quiet"], {
				cwd: root,
				env: gitEnvironment,
			});
			execFileSync("git", ["add", "tools/pins/siblings.json"], {
				cwd: root,
				env: gitEnvironment,
			});
			const removed = pruneStrayWorkspacePackages(root);
			assert.deepEqual(removed, [join(root, "tools", "stale")]);
			assert.ok(existsSync(join(root, "tools", "pins", "siblings.json")));
		});
	});
});
