import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { repoPath, repoRoot, WORKSPACE_MARKER } from "../src/index.ts";

const here = dirname(fileURLToPath(import.meta.url));
const outside = mkdtempSync(join(tmpdir(), "hobo-repo-root-"));

afterAll(() => {
	rmSync(outside, { recursive: true, force: true });
});

describe("repoRoot", () => {
	const root = repoRoot(import.meta.url);

	it("walks up to the directory holding pnpm-workspace.yaml", () => {
		expect(existsSync(join(root, WORKSPACE_MARKER))).toBe(true);
		expect(existsSync(join(root, "tools", "repo-root", "package.json"))).toBe(
			true,
		);
	});

	it("gives the same root from a file URL, a file path, a directory and a directory URL", () => {
		expect(repoRoot(fileURLToPath(import.meta.url))).toBe(root);
		expect(repoRoot(here)).toBe(root);
		expect(repoRoot(pathToFileURL(`${here}/`))).toBe(root);
		expect(repoRoot(new URL(import.meta.url))).toBe(root);
		expect(repoRoot(root)).toBe(root);
	});

	it("refuses a start outside any workspace instead of guessing", () => {
		expect(() => repoRoot(outside)).toThrow(/no pnpm-workspace\.yaml above/u);
	});
});

describe("repoPath", () => {
	it("joins segments onto the root", () => {
		expect(repoPath(import.meta.url, "mise.toml")).toBe(
			join(repoRoot(import.meta.url), "mise.toml"),
		);
	});
});
