import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readsLiveTree } from "../lib/live-tree.mts";

readsLiveTree("packages/internal/core/kernel/src/**");

const root = join(import.meta.dirname, "..", "..");
const KERNEL_SOURCES = "packages/internal/core/kernel/src";

describe("release image bootstrap", () => {
	it("starts in a checkout without installed workspace dependencies", () => {
		const fixture = mkdtempSync(join(tmpdir(), "hobo-oci-bootstrap-"));
		try {
			for (const dir of ["ci", "lib", "release"]) {
				cpSync(join(root, "scripts", dir), join(fixture, "scripts", dir), {
					recursive: true,
				});
			}
			cpSync(join(root, KERNEL_SOURCES), join(fixture, KERNEL_SOURCES), {
				recursive: true,
			});
			cpSync(join(root, "package.json"), join(fixture, "package.json"));
			const result = spawnSync(
				process.execPath,
				[
					"--no-warnings",
					join(fixture, "scripts/release/build-release-oci-image.mts"),
				],
				{ cwd: fixture, encoding: "utf8", timeout: 30_000 },
			);
			expect(result.status, result.stderr).toBe(2);
			expect(result.stderr).toContain(
				"usage: node scripts/release/build-release-oci-image.mts",
			);
		} finally {
			rmSync(fixture, { recursive: true, force: true });
		}
	});
});
