import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { it } from "node:test";
import ts from "typescript";
import { readsLiveTree } from "../lib/live-tree.mts";
import { packageDirsByName, REPO_ROOT } from "../lib/workspace-packages.mts";

readsLiveTree(
	"**/package.json",
	"apps/**/core/**/*.{ts,tsx}",
	"apps/**/public/manifest.webmanifest",
	"apps/*/**/cli/**",
	"apps/*/**/pwa/**",
);

const workspaces = packageDirsByName();
const applications = [...workspaces.values()].filter(
	(dir): dir is string => dir?.startsWith("apps/") === true,
);

it("keeps application cores independent of providers and front ends", () => {
	for (const app of applications) {
		for (const root of ["core", "src/core"]) {
			const directory = join(REPO_ROOT, app, root);
			if (!existsSync(directory)) continue;
			for (const file of readdirSync(directory, {
				recursive: true,
				encoding: "utf8",
			})) {
				if (!/\.tsx?$/u.test(file) || file.includes("node_modules")) continue;
				const source = readFileSync(join(directory, file), "utf8");
				const origin = posix.join(app, root, file.replaceAll("\\", "/"));
				for (const { fileName } of ts.preProcessFile(source, true, true)
					.importedFiles) {
					const target = fileName.startsWith(".")
						? posix.join(posix.dirname(origin), fileName)
						: workspaces.get(fileName.split("/").slice(0, 2).join("/"));
					if (!target) continue;
					assert.doesNotMatch(
						target,
						/^(?:packages\/internal\/providers\/|apps\/(?:cli$|[^/]+\/(?:src\/)?(?:platform|cli|pwa|mcp|acp)(?:\/|$)))/u,
						`${origin} imports ${fileName}`,
					);
				}
			}
		}
	}
});

it("keeps executable and browser entry points under the owning app", () => {
	for (const app of applications) {
		const path = join(REPO_ROOT, app);
		const manifest = JSON.parse(
			readFileSync(join(path, "package.json"), "utf8"),
		);
		if (manifest.bin && !app.endsWith("/cli"))
			assert.ok(existsSync(join(path, "cli")), app);
		if (existsSync(join(path, "public/manifest.webmanifest")))
			assert.ok(existsSync(join(path, "pwa")), app);
	}
});

it("keeps the CI executable and provider dependencies in the CLI workspace", () => {
	const manifest = (role: string) =>
		JSON.parse(
			readFileSync(join(REPO_ROOT, "apps/ci", role, "package.json"), "utf8"),
		);
	const core = manifest(".");
	const cli = manifest("cli");
	assert.equal(core.bin, undefined);
	assert.equal(cli.bin["hobo-ci"], "./dist/cli.js");
	assert.ok(cli.dependencies[core.name]);
	const deps = { ...core.dependencies, ...core.optionalDependencies };
	for (const name of Object.keys(deps)) {
		assert.notEqual(name, cli.name);
		assert.doesNotMatch(
			name,
			/^@(hobo\/(ci-gh-|secrets-)|1password\/|bitwarden\/)/u,
		);
	}
});
