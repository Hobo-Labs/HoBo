import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { describe, it } from "node:test";
import { readsLiveTree } from "../lib/live-tree.mts";
import { readRootImports, relativeSpecifier } from "../lib/root-imports.mts";

readsLiveTree("packages/internal/core/kernel/src/**");

const root = join(import.meta.dirname, "..", "..");
const rootImports = readRootImports(
	readFileSync(join(root, "package.json"), "utf8"),
);
const kernel = "packages/internal/core/kernel/src/";

function runtimeImports(path: string): string[] {
	const source = readFileSync(join(root, path), "utf8");
	return [
		...source.matchAll(
			/^(?:import|export)\s+(?!type\b)[^;]*?\bfrom\s+"([^"]+)";$/gms,
		),
	].map((match) => relativeSpecifier(rootImports, path, match[1] ?? ""));
}

describe("scripts/lib/input-schemas.mts", () => {
	it("loads only kernel sources that import nothing at run time, so it runs before pnpm install", () => {
		const modules = runtimeImports("scripts/lib/input-schemas.mts").map(
			(specifier) =>
				relative(root, join(root, dirname("scripts/lib/x"), specifier)),
		);
		assert.ok(modules.length > 0);
		for (const module of modules) {
			assert.ok(module.startsWith(kernel), module);
			assert.deepEqual(runtimeImports(module), [], module);
		}
	});
});
