import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { describe, it } from "node:test";
import type { JsonValue } from "#hobo/core/json";
import { resolveWorkspaceSources } from "../../vitest.coverage.config.ts";
import { createWalker, exportTarget } from "../ci/dependent-tests.mts";
import { reach } from "../ci/job-scope.mts";
import { importGraph } from "../ci/plan-replay.mts";
import { readsLiveTree } from "../lib/live-tree.mts";
import { requiredClosure } from "../lib/required-closure.mts";
import { readRootImports, relativeSpecifier } from "../lib/root-imports.mts";
import { readWorkspaceInventory } from "../lib/workspace-packages.mts";

readsLiveTree("**/package.json", "{apps,packages,tools}/**/*.ts");

const root = join(import.meta.dirname, "..", "..");
const imports = readRootImports(
	readFileSync(join(root, "package.json"), "utf8"),
);

const REEXPORT =
	/\bexport\s+(?:type\s+)?(?:\*[^;"]*|\{[^}]*\})\s*from\s*"(\.[^"]+)"/gu;

function publishedModules(dir: string): ReadonlySet<string> {
	const manifest: Readonly<{ exports?: Readonly<Record<string, JsonValue>> }> =
		JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8"));
	const pending = Object.keys(manifest.exports ?? {}).map((subpath) =>
		posix
			.join(dir, exportTarget(manifest, subpath) ?? "")
			.replace("/dist/", "/src/"),
	);
	const published = new Set<string>();
	for (const path of pending) {
		const source = path.replace(/(?:\.d)?\.[jt]s$/u, ".ts");
		if (published.has(source) || !/\/src\/.*\.ts$/u.test(source)) continue;
		if (!existsSync(join(root, source))) continue;
		published.add(source);
		for (const [, target = ""] of readFileSync(
			join(root, source),
			"utf8",
		).matchAll(REEXPORT))
			pending.push(posix.join(posix.dirname(source), target));
	}
	return published;
}

function hasExports(dir: string): boolean {
	const manifest: Readonly<{ exports?: JsonValue }> = JSON.parse(
		readFileSync(join(root, dir, "package.json"), "utf8"),
	);
	return manifest.exports !== undefined;
}

function builtEntry(dir: string, subpath: string): string {
	const manifest: Readonly<{ exports?: Readonly<Record<string, JsonValue>> }> =
		JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8"));
	const entry = exportTarget(manifest, subpath === "" ? "." : `./${subpath}`);
	assert.ok(entry, `${dir} does not export "${subpath}"`);
	return posix.join(dir, entry).replace(/(?:\.d)?\.[jt]s$/u, ".js");
}

function testEntry(dir: string, subpath: string): string {
	const manifest: Readonly<{ exports?: Readonly<Record<string, JsonValue>> }> =
		JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8"));
	const entry = exportTarget(manifest, `./${subpath}`);
	assert.ok(entry, `${dir} does not export "${subpath}"`);
	assert.ok(
		subpath.startsWith("testing/"),
		`${dir} exports test code as "${subpath}", outside testing/`,
	);
	return posix.join(dir, entry);
}

function wholePackagesFromSource(
	entries: Iterable<readonly [string, string]>,
): string[] {
	return [...entries]
		.filter(([, target]) => /\/src\/index\.[cm]?tsx?$/u.test(target))
		.map(([specifier]) => specifier);
}

function owner(specifier: string): Readonly<{ dir: string }> {
	const [scope = "", name = ""] = specifier.split("/");
	const found = readWorkspaceInventory(root).find(
		(candidate) => candidate.name === `@${scope.slice(1)}/${name}`,
	);
	assert.ok(found, `${specifier} names no workspace package`);
	return found;
}

type Resolve = (specifier: string) => string | undefined;

function loadedFromTwoPlaces(resolve: Resolve): string[] {
	return [...imports].flatMap(([specifier, target]) => {
		const { dir } = owner(specifier);
		const subpath = specifier.split("/").slice(2).join("/");
		const manifest: Readonly<{
			exports?: Readonly<Record<string, JsonValue>>;
		}> = JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8"));
		const published =
			manifest.exports &&
			exportTarget(manifest, subpath === "" ? "." : `./${subpath}`);
		const loaded = resolve(specifier) ?? join(root, target);
		const named =
			published &&
			(resolve(`@${specifier.slice(1)}`) ?? join(root, dir, published));
		return loaded.includes("/dist/") || (named && named !== loaded)
			? [specifier]
			: [];
	});
}

describe("the coverage lane", () => {
	const { resolveId } = resolveWorkspaceSources();

	it("loads a workspace module from one source file under either spelling", () => {
		assert.deepEqual(loadedFromTwoPlaces(resolveId), []);
	});

	it("is refused when it follows #hobo imports to where Node finds them", () => {
		const split = loadedFromTwoPlaces((specifier) =>
			imports.has(specifier) ? undefined : resolveId(specifier),
		);
		assert.ok(split.includes("#hobo/core"));
		assert.deepEqual(
			split,
			[...imports]
				.filter(([, target]) => target.includes("/dist/"))
				.map(([specifier]) => specifier),
		);
	});
});

describe("the root package's #hobo imports", () => {
	it("name a module the package publishes through its exports", () => {
		assert.ok(imports.size > 0);
		const published = new Map<string, ReadonlySet<string>>();
		for (const [specifier, target] of imports) {
			const { dir } = owner(specifier);
			const subpath = specifier.split("/").slice(2).join("/");
			if (target.startsWith(`${dir}/`) && target.includes("/dist/")) {
				assert.equal(target, builtEntry(dir, subpath), specifier);
				continue;
			}
			if (!hasExports(dir)) {
				assert.equal(target, `${dir}/${subpath}.ts`, specifier);
				continue;
			}
			if (target.startsWith(`${dir}/test/`)) {
				assert.equal(target, testEntry(dir, subpath), specifier);
				continue;
			}
			const modules = published.get(dir) ?? publishedModules(dir);
			published.set(dir, modules);
			assert.ok(modules.has(target), `${specifier}: ${target}`);
			assert.ok(
				[`${subpath}.ts`, `${subpath}/index.ts`].some(
					(path) => target === `${dir}/src/${path}`,
				),
				`${specifier} must match the path of ${target}`,
			);
		}
	});

	it("never offer a whole package from source, which its dist consumers would duplicate", () => {
		assert.deepEqual(wholePackagesFromSource(imports), []);
		assert.deepEqual(
			wholePackagesFromSource([
				...imports,
				["#hobo/core", "./packages/internal/core/kernel/src/index.ts"],
			]),
			["#hobo/core"],
		);
	});

	it("are type-checked by one checker, so no machine hides a duplicate type", () => {
		const { scripts }: Readonly<{ scripts: Readonly<Record<string, string>> }> =
			JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
		const compilers = (scripts["typecheck:root"] ?? "").split("&&");
		assert.ok(compilers.length > 0);
		for (const compiler of compilers)
			assert.match(compiler, /\btsrs -p \S+ --checkers 1\b/u);
	});

	it("fail to type-check when one package's types come from src and dist", (t) => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-type-copies-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const write = (file: string, text: string) => {
			mkdirSync(join(dir, posix.dirname(file)), { recursive: true });
			writeFileSync(join(dir, file), text);
		};
		write("pkg/src/index.ts", "export class Id { private key = 1; }\n");
		write("pkg/dist/index.d.ts", "export declare class Id { private key; }\n");
		write(
			"tsconfig.json",
			JSON.stringify({
				compilerOptions: {
					module: "nodenext",
					noEmit: true,
					strict: true,
					types: [],
				},
				files: ["use.ts"],
			}),
		);
		const check = (made: string) => {
			write(
				"use.ts",
				`import { Id } from "${made}";\nimport type { Id as Wanted } from "./pkg/dist/index.js";\nexport const id: Wanted = new Id();\n`,
			);
			return spawnSync(
				join(root, "node_modules/.bin/tsrs"),
				["--noEmit", "-p", join(dir, "tsconfig.json"), "--checkers", "1"],
				{ encoding: "utf8" },
			);
		};
		const mixed = check("./pkg/src/index.js");
		assert.notEqual(mixed.status, 0);
		assert.match(mixed.stdout, /separate declarations of a private property/u);
		assert.equal(check("./pkg/dist/index.js").status, 0);
	});

	it("reports a package's private module as unpublished", () => {
		const kernel = "packages/internal/core/kernel";
		const modules = publishedModules(kernel);
		assert.ok(modules.has(`${kernel}/src/order.ts`));
		assert.equal(modules.has(`${kernel}/src/protobuf-codec.ts`), false);
	});

	it("refuses a built module the package does not export", () => {
		const release = "packages/internal/providers/cd/release";
		assert.equal(builtEntry(release, ""), `${release}/dist/index.js`);
		assert.throws(() => builtEntry(release, "private"), /does not export/u);
	});

	it("refuses a test module the package does not export as testing", () => {
		const github = "packages/internal/providers/cloud/github";
		assert.equal(
			testEntry(github, "testing/world"),
			`${github}/test/support/world.ts`,
		);
		assert.throws(
			() => testEntry(github, "testing/lifecycle"),
			/does not export/u,
		);
		assert.throws(() => testEntry(github, "testing"), /outside testing/u);
	});

	it("resolve to the path a relative import would have used", () => {
		const declared = readRootImports(
			'{"imports":{"#hobo/core/order":"./packages/core/src/order.ts"}}',
		);
		assert.equal(
			relativeSpecifier(declared, "scripts/ci/a.mts", "#hobo/core/order"),
			"../../packages/core/src/order.ts",
		);
		assert.equal(
			relativeSpecifier(declared, "a.mts", "#hobo/core/order"),
			"./packages/core/src/order.ts",
		);
		assert.equal(
			relativeSpecifier(declared, "a.mts", "node:path"),
			"node:path",
		);
	});
});

describe("every import scanner", () => {
	const kernel = "packages/internal/core/kernel";
	const source = `${kernel}/src/order.ts`;
	const entry = "scripts/ci/entry.mts";
	const dependent = `${kernel}/test/entry.test.ts`;
	const files = new Map([
		[
			"package.json",
			`{"name":"root","imports":{"#hobo/core/order":"./${source}"}}`,
		],
		[`${kernel}/package.json`, '{"name":"@hobo/core"}'],
		[source, "export const order = 1;\n"],
		[entry, 'import { order } from "#hobo/core/order";\nexport { order };\n'],
		[
			dependent,
			`import "${posix.relative(posix.dirname(dependent), entry)}";\n`,
		],
	]);
	const repo = {
		files: new Set(files.keys()),
		read: (path: string) => files.get(path),
		isFile: (path: string) => files.has(path),
		workspaces: [{ dir: kernel, name: "@hobo/core", dependencies: [] }],
	};

	it("follows a #hobo import to the package source", () => {
		assert.equal(
			createWalker(repo).reaches(entry, new Set([source]), true),
			source,
		);
		const scope = reach([entry], repo);
		assert.ok("dirs" in scope && scope.dirs.has(kernel));
		assert.deepEqual(importGraph(repo).reachedTests([source]), [dependent]);
		const closure = requiredClosure(repo, [entry]);
		assert.ok(closure.has(source) && closure.has("package.json"));
	});
});
