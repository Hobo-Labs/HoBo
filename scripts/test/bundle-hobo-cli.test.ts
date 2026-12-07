import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "vitest";
import {
	packageName,
	rewriteImportMeta,
	shippedFiles,
	workspaceModulePath,
} from "../release/bundle-hobo-cli.mts";

it("points each workspace module's import.meta.url at its mirrored path in the bundle", () => {
	const rewritten = rewriteImportMeta(
		'const root = join(dirname(fileURLToPath(import.meta.url)), "..", "patterns");',
		"packages/core/patterns/dist/catalog.js",
	);
	assert.equal(
		rewritten,
		'const root = join(dirname(fileURLToPath(new URL("packages/core/patterns/dist/catalog.js",__hoboBundleRoot).href)), "..", "patterns");',
	);
});

it("rewrites only workspace modules, never installed packages", () => {
	assert.equal(
		workspaceModulePath(
			"/repo/packages/core/patterns/dist/catalog.js",
			"/repo",
		),
		"packages/core/patterns/dist/catalog.js",
	);
	assert.equal(
		workspaceModulePath(
			"/repo/node_modules/.pnpm/x@1/node_modules/x/index.js",
			"/repo",
		),
		undefined,
	);
	assert.equal(workspaceModulePath("/elsewhere/index.js", "/repo"), undefined);
});

it("names the package an external import comes from", () => {
	assert.equal(packageName("esbuild"), "esbuild");
	assert.equal(packageName("@number0/iroh/index.js"), "@number0/iroh");
	assert.equal(packageName("typescript/lib/typescript.js"), "typescript");
});

it("ships a package's data files and built client, not its dist code", async () => {
	const root = await mkdtemp(join(tmpdir(), "hobo-cli-bundle-"));
	try {
		const pkg = join(root, "packages/demo");
		await mkdir(join(pkg, "patterns"), { recursive: true });
		await mkdir(join(pkg, "dist/client"), { recursive: true });
		await writeFile(
			join(pkg, "package.json"),
			JSON.stringify({ files: ["dist", "patterns", "missing", "LICENSE"] }),
		);
		await writeFile(join(pkg, "LICENSE"), "MIT\n");
		assert.deepEqual(shippedFiles("packages/demo", root), {
			directory: "packages/demo",
			files: ["patterns", "LICENSE", "dist/client"],
		});
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
