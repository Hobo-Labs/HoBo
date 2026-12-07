import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	binShimPackage,
	bundleReleaseApp,
	COMPILE_CACHE_DIR,
	compileCacheForUser,
	dropPackageFiles,
	entrypointShim,
	externalPackageName,
	RELEASE_IMAGE_UID,
	rebaseModulePaths,
	shipsBesideBundle,
	stagePluginClosure,
} from "../release/bundle-release-app.mts";

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

function write(path: string, contents: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, contents);
}

function storePackage(
	app: string,
	entry: string,
	name: string,
	files: Record<string, string>,
): string {
	const dir = join(app, "node_modules", ".pnpm", entry, "node_modules", name);
	for (const [file, contents] of Object.entries(files))
		write(join(dir, file), contents);
	return dir;
}

function link(from: string, to: string): void {
	mkdirSync(dirname(from), { recursive: true });
	symlinkSync(to, from);
}

function deployedApp(): string {
	const root = mkdtempSync(join(tmpdir(), "bundle-release-app-"));
	dirs.push(root);
	const app = join(root, "app");
	write(join(app, "package.json"), '{"name":"app","type":"module"}');
	write(join(app, "wit", "world.wit"), "package app:world;\n");
	write(join(app, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
	write(
		join(app, "dist", "bin", "app.js"),
		[
			"#!/usr/bin/env node",
			'import { readFileSync } from "node:fs";',
			'import { pathToFileURL } from "node:url";',
			'import { greeting } from "greeter";',
			'import { kept } from "kept";',
			'const wit = readFileSync(new URL("../../wit/world.wit", import.meta.url), "utf8");',
			"if (import.meta.url !== pathToFileURL(process.argv[1]).href) process.exit(3);",
			'if (process.argv[2] === "--help") console.log(greeting(), kept(), wit.trim());',
			'else import("not-installed").catch(() => console.log("optional import missing"));',
			"",
		].join("\n"),
	);
	const greeter = storePackage(app, "greeter@1.0.0", "greeter", {
		"package.json": '{"name":"greeter","type":"module","exports":"./index.js"}',
		"index.js":
			'import { readFileSync } from "node:fs";\nexport const greeting = () => readFileSync(new URL("./greeting.txt", import.meta.url), "utf8").trim();\n',
		"greeting.txt": "hello\n",
		"README.md": "docs\n",
	});
	const kept = storePackage(app, "kept@1.0.0", "kept", {
		"package.json": '{"name":"kept","type":"module","exports":"./index.js"}',
		"index.js": 'export { kept } from "kept-dep";\n',
		"README.md": "docs\n",
		"cli.js": "console.log('kept cli');\n",
	});
	storePackage(app, "kept-dep@1.0.0", "kept-dep", {
		"package.json":
			'{"name":"kept-dep","type":"module","exports":"./index.js"}',
		"index.js": 'export const kept = () => "kept";\n',
	});
	storePackage(app, "unused@1.0.0", "unused", {
		"package.json": '{"name":"unused"}',
		"index.js": "module.exports = 1;\n",
	});
	link(
		join(kept, "..", "kept-dep"),
		"../../kept-dep@1.0.0/node_modules/kept-dep",
	);
	link(
		join(app, "node_modules", "greeter"),
		".pnpm/greeter@1.0.0/node_modules/greeter",
	);
	link(join(app, "node_modules", "kept"), ".pnpm/kept@1.0.0/node_modules/kept");
	link(
		join(app, "node_modules", "unused"),
		".pnpm/unused@1.0.0/node_modules/unused",
	);
	write(
		join(app, "node_modules", ".bin", "kept"),
		'#!/bin/sh\nexec node "$basedir/../kept/index.js" "$@"\n',
	);
	write(
		join(app, "node_modules", ".bin", "kept-cli"),
		'#!/bin/sh\nexec node "$basedir/../kept/cli.js" "$@"\n',
	);
	write(
		join(app, "node_modules", ".bin", "unused"),
		'#!/bin/sh\nexec node "$basedir/../unused/index.js" "$@"\n',
	);
	expect(existsSync(greeter)).toBe(true);
	return app;
}

describe("bundleReleaseApp", () => {
	it("bundles the entry, keeps assets at their paths and ships only the kept closure", async () => {
		const app = deployedApp();
		await bundleReleaseApp(
			app,
			[{ name: "app", entrypoint: "dist/bin/app.js" }],
			{
				keep: ["kept"],
				lazy: [],
				omit: [],
			},
		);
		const run = (...args: string[]) =>
			spawnSync(
				process.execPath,
				[join(app, "dist", "bin", "app.js"), ...args],
				{
					encoding: "utf8",
				},
			).stdout.trim();
		expect(run("--help")).toBe("hello kept package app:world;");
		expect(run()).toBe("optional import missing");
		const store = join(app, "node_modules", ".pnpm");
		expect(existsSync(join(store, "kept@1.0.0"))).toBe(true);
		expect(existsSync(join(store, "kept-dep@1.0.0"))).toBe(true);
		expect(existsSync(join(store, "unused@1.0.0"))).toBe(false);
		expect(existsSync(join(app, "node_modules", ".bin", "kept"))).toBe(true);
		expect(existsSync(join(app, "node_modules", ".bin", "unused"))).toBe(false);
		expect(existsSync(join(app, "pnpm-lock.yaml"))).toBe(false);
		expect(
			existsSync(
				join(store, "greeter@1.0.0", "node_modules", "greeter", "greeting.txt"),
			),
		).toBe(true);
		expect(
			existsSync(
				join(store, "greeter@1.0.0", "node_modules", "greeter", "index.js"),
			),
		).toBe(false);
		expect(
			existsSync(
				join(store, "greeter@1.0.0", "node_modules", "greeter", "README.md"),
			),
		).toBe(false);
		expect(readFileSync(join(app, "dist", "bin", "app.js"), "utf8")).toContain(
			'await import("../../bundle/app.js");',
		);
		expect(readdirSync(join(app, COMPILE_CACHE_DIR)).length).toBeGreaterThan(0);
		expect(existsSync(join(app, "bundle", "app.js"))).toBe(true);
		expect(existsSync(`${app}.full`)).toBe(false);
	});

	it("drops staged package files and the shims that pointed at them", () => {
		const app = deployedApp();
		dropPackageFiles(app, [
			"kept/README.md",
			"kept/cli.js",
			"kept-dep/index.js",
		]);
		const store = join(app, "node_modules", ".pnpm");
		expect(
			existsSync(
				join(store, "kept@1.0.0", "node_modules", "kept", "README.md"),
			),
		).toBe(false);
		expect(
			existsSync(
				join(store, "kept-dep@1.0.0", "node_modules", "kept-dep", "index.js"),
			),
		).toBe(false);
		expect(existsSync(join(app, "node_modules", ".bin", "kept-cli"))).toBe(
			false,
		);
		expect(existsSync(join(app, "node_modules", ".bin", "kept"))).toBe(true);
		expect(() => dropPackageFiles(app, ["kept/README.md"])).toThrow(
			/release drop path is not staged: kept\/README.md/u,
		);
	});

	it("evaluates a lazy package on its first property read", async () => {
		const app = deployedApp();
		write(
			join(app, "dist", "bin", "app.js"),
			[
				'import * as heavy from "heavy";',
				'if (process.argv[2] === "--help") console.log("help");',
				"else { const before = globalThis.heavyLoaded; console.log(`${before} ${heavy.answer} ${globalThis.heavyLoaded}`); }",
				"",
			].join("\n"),
		);
		storePackage(app, "heavy@1.0.0", "heavy", {
			"package.json": '{"name":"heavy","main":"./index.js"}',
			"index.js": "globalThis.heavyLoaded = true;\nexports.answer = 42;\n",
		});
		link(
			join(app, "node_modules", "heavy"),
			".pnpm/heavy@1.0.0/node_modules/heavy",
		);
		await bundleReleaseApp(
			app,
			[{ name: "app", entrypoint: "dist/bin/app.js" }],
			{ keep: [], lazy: ["heavy"], omit: [] },
		);
		const output = spawnSync(
			process.execPath,
			[join(app, "dist", "bin", "app.js")],
			{ encoding: "utf8" },
		).stdout.trim();
		expect(output).toBe("undefined 42 true");
	});

	it("ships no omitted package and throws only when it is read", async () => {
		const app = deployedApp();
		write(
			join(app, "dist", "bin", "app.js"),
			[
				'import heavy from "heavy";',
				'if (process.argv[2] === "--help") console.log("help");',
				"else { try { heavy.answer; } catch (error) { console.log(error.message); } }",
				"",
			].join("\n"),
		);
		storePackage(app, "heavy@1.0.0", "heavy", {
			"package.json": '{"name":"heavy","main":"./index.js"}',
			"index.js": "exports.answer = 42;\n",
		});
		link(
			join(app, "node_modules", "heavy"),
			".pnpm/heavy@1.0.0/node_modules/heavy",
		);
		await bundleReleaseApp(
			app,
			[{ name: "app", entrypoint: "dist/bin/app.js" }],
			{ keep: [], lazy: [], omit: ["heavy"] },
		);
		const output = spawnSync(
			process.execPath,
			[join(app, "dist", "bin", "app.js")],
			{ encoding: "utf8" },
		).stdout.trim();
		expect(output).toBe("heavy is not shipped in this image");
		expect(existsSync(join(app, "node_modules", ".pnpm", "heavy@1.0.0"))).toBe(
			false,
		);
	});

	it("stages a plugin as the closure of its roots in the app's store layout", () => {
		const app = deployedApp();
		const plugin = join(dirname(app), "plugins", "kept-plugin");
		stagePluginClosure(app, plugin, ["kept"]);
		const store = join(plugin, "node_modules", ".pnpm");
		expect(existsSync(join(store, "kept@1.0.0"))).toBe(true);
		expect(existsSync(join(store, "kept-dep@1.0.0"))).toBe(true);
		expect(existsSync(join(store, "unused@1.0.0"))).toBe(false);
		expect(
			existsSync(join(plugin, "node_modules", "kept", "package.json")),
		).toBe(true);
		expect(() => stagePluginClosure(app, plugin, ["missing"])).toThrow(
			/plugin roots are not installed.*missing/u,
		);
	});

	it("restores the full app when the bundled help differs", async () => {
		const app = deployedApp();
		write(
			join(app, "dist", "bin", "app.js"),
			'console.log(typeof __hoboAppRoot === "undefined" ? "full" : "bundled");\n',
		);
		await expect(
			bundleReleaseApp(app, [{ name: "app", entrypoint: "dist/bin/app.js" }], {
				keep: [],
				lazy: [],
				omit: [],
			}),
		).rejects.toThrow(/bundled app --help differs/u);
		expect(existsSync(join(app, "dist", "bin", "app.js"))).toBe(true);
		expect(existsSync(join(app, "node_modules", "unused"))).toBe(true);
		expect(existsSync(`${app}.full`)).toBe(false);
	});
});

describe("bundle path rules", () => {
	it("points module paths at the file's original location", () => {
		const rebased = rebaseModulePaths(
			"#!/usr/bin/env node\nconst here = new URL('.', import.meta.url);\n",
			"node_modules/x/index.js",
		);
		expect(rebased).not.toContain("#!");
		expect(rebased).not.toContain("import.meta.url");
		expect(rebased).toContain(
			'new URL("node_modules/x/index.js", __hoboAppRoot)',
		);
		expect(rebaseModulePaths("export const a = 1;\n", "x.js")).toBe(
			"export const a = 1;\n",
		);
	});

	it("ships own-package files and third-party assets, not third-party sources", () => {
		const own =
			"node_modules/.pnpm/@hobo+a/node_modules/@hobo/a/templates/app.ts";
		const third = "node_modules/.pnpm/x@1/node_modules/x";
		expect(shipsBesideBundle(own, false)).toBe(true);
		expect(shipsBesideBundle("dist/templates/main.js", false)).toBe(true);
		expect(shipsBesideBundle("dist/bin/app.js", true)).toBe(false);
		expect(shipsBesideBundle(`${third}/core.wasm`, false)).toBe(true);
		expect(shipsBesideBundle(`${third}/src/index.ts`, false)).toBe(false);
		expect(shipsBesideBundle(`${third}/README.md`, false)).toBe(false);
		expect(shipsBesideBundle(`${third}/index.js.map`, false)).toBe(false);
		expect(
			shipsBesideBundle(
				"node_modules/.pnpm/@hobo+a/node_modules/@hobo/a/dist/index.d.ts",
				false,
			),
		).toBe(false);
		expect(shipsBesideBundle("dist/bin/app.d.ts", false)).toBe(false);
		expect(
			shipsBesideBundle(
				"node_modules/.pnpm/@hobo+a/node_modules/@hobo/a/seed/hobo.d.ts",
				false,
			),
		).toBe(true);
	});

	it("imports the bundle from the original entry path", () => {
		expect(entrypointShim({ name: "main", entrypoint: "main.js" })).toContain(
			'await import("./bundle/main.js");',
		);
		expect(
			entrypointShim({ name: "main", entrypoint: "dist/main.js" }),
		).toContain('await import("../bundle/main.js");');
	});

	it("reads the compile cache shipped beside the bundle, wherever the app is", () => {
		const shim = entrypointShim({ name: "main", entrypoint: "dist/main.js" });
		expect(shim).toContain(
			`new URL("../${COMPILE_CACHE_DIR}", import.meta.url)`,
		);
		expect(shim).toContain("portable: true");
	});

	it("keys the compile cache to the user the release image runs as", () => {
		expect(
			compileCacheForUser("v24.22.2-x64-964aae3f-0", 0, RELEASE_IMAGE_UID),
		).toBe("v24.22.2-x64-964aae3f-1000");
		expect(compileCacheForUser("v24.22.2-x64-964aae3f-1001", 1001, 1000)).toBe(
			"v24.22.2-x64-964aae3f-1000",
		);
		expect(compileCacheForUser("v24.22.2-x64-964aae3f-1000", 1000, 1000)).toBe(
			"v24.22.2-x64-964aae3f-1000",
		);
		expect(compileCacheForUser("v24.22.2-x64-964aae3f-10", 0, 1000)).toBe(
			"v24.22.2-x64-964aae3f-10",
		);
	});

	it("names the package a pnpm .bin shim runs", () => {
		expect(
			binShimPackage('exec node  "$basedir/../@bufbuild/buf/bin/buf" "$@"'),
		).toBe("@bufbuild/buf");
		expect(binShimPackage('exec node "$basedir/../tsx/dist/cli.mjs"')).toBe(
			"tsx",
		);
		expect(binShimPackage("exec node ./local.js")).toBeUndefined();
	});

	it("names the package an external specifier belongs to", () => {
		expect(externalPackageName("tsx/esm/api")).toBe("tsx");
		expect(externalPackageName("@scope/pkg/sub")).toBe("@scope/pkg");
		expect(externalPackageName("./local.node")).toBeUndefined();
		expect(externalPackageName("node:fs")).toBeUndefined();
	});
});
