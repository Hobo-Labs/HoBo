import assert from "node:assert/strict";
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
import { requiredClosure } from "../checks/sparse-checkout-closure.mts";
import { createWalker, exportTarget } from "../ci/dependent-tests.mts";
import { reach } from "../ci/job-scope.mts";
import { importGraph } from "../ci/plan-replay.mts";
import { buildImportGraph } from "../lib/lint-graph.mts";
import { readRootImports, relativeSpecifier } from "../lib/root-imports.mts";
import { readWorkspaceInventory } from "../lib/workspace-packages.mts";

const root = join(import.meta.dirname, "..", "..");
const imports = readRootImports(
	readFileSync(join(root, "package.json"), "utf8"),
);

function publishedSource(specifier: string): string | undefined {
	const [scope = "", name = "", ...subpath] = specifier.split("/");
	const owner = readWorkspaceInventory(root).find(
		(candidate) => candidate.name === `@${scope.slice(1)}/${name}`,
	);
	if (owner === undefined) return undefined;
	const target = exportTarget(
		JSON.parse(readFileSync(join(root, owner.dir, "package.json"), "utf8")),
		[".", ...subpath].join("/"),
	);
	return target === undefined
		? undefined
		: posix
				.join(owner.dir, target)
				.replace("/dist/", "/src/")
				.replace(/(?:\.d)?\.[jt]s$/u, ".ts");
}

describe("the root package's #hobo imports", () => {
	it("name the source of a subpath the package exports, and nothing else", () => {
		assert.ok(imports.size > 0);
		for (const [specifier, target] of imports) {
			assert.equal(target, publishedSource(specifier), specifier);
			assert.ok(existsSync(join(root, target)), target);
		}
	});

	it("reports a package's private module as having no published source", () => {
		assert.equal(publishedSource("#hobo/core/_generated/cue"), undefined);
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

	it("follows it in the lint graph", () => {
		const checkout = mkdtempSync(join(tmpdir(), "hobo-root-imports-"));
		try {
			for (const [path, text] of files) {
				mkdirSync(join(checkout, posix.dirname(path)), { recursive: true });
				writeFileSync(join(checkout, path), text);
			}
			const graph = buildImportGraph(
				checkout,
				new Map([...files.keys()].map((path) => [path, path])),
				undefined,
			);
			assert.ok(graph.edges.get(entry)?.includes(source));
			assert.deepEqual([...graph.unresolved], []);
		} finally {
			rmSync(checkout, { recursive: true, force: true });
		}
	});
});
