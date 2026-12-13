import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { it } from "vitest";
import { packageDirForName } from "../lib/workspace-packages.mts";
import {
	bundleCliSdk,
	prepareCliSdkManifest,
} from "../release/bundle-cli-sdk.mts";

const root = join(import.meta.dirname, "../..");
const run = promisify(execFile);
const readJson = async (path: string) =>
	JSON.parse(await readFile(path, "utf8"));

it("packs CLI assets with npm-preserved starter dotfiles and verifiable provenance", async () => {
	const temp = await mkdtemp(join(tmpdir(), "hobo-cli-bundle-"));
	try {
		await cp(join(root, "packages/core/commands/dist"), join(temp, "dist"), {
			recursive: true,
		});
		await cp(
			join(root, "packages/core/commands/LICENSE"),
			join(temp, "LICENSE"),
		);
		const manifest = prepareCliSdkManifest(
			await readJson(join(root, "packages/core/commands/package.json")),
			root,
		);
		await writeFile(
			join(temp, "package.json"),
			JSON.stringify({
				...manifest,
				scripts: undefined,
				devDependencies: undefined,
			}),
		);
		await bundleCliSdk(temp, root);
		const provenance = await readJson(join(temp, "BUNDLE-PROVENANCE.json"));
		assert.equal(
			provenance.packages["@hobo/codegen"].path,
			"packages/core/codegen",
		);
		assert.equal(manifest.dependencies?.["@hobo/codegen"], undefined);
		assert.equal(
			provenance.packages["@hobo/app-build"].path,
			"packages/core/app-build",
		);
		assert.equal(manifest.dependencies?.["@hobo/app-build"], undefined);
		assert.equal(
			provenance.packages["ts-autocode-training"].license,
			"0aab615b233f9f7dfdaa6b1202c1eb5e76246eb7af091dd2bce6530a2a8b2b74",
		);
		const { stdout } = await run(
			"npm",
			["pack", "--ignore-scripts", "--json"],
			{
				cwd: temp,
				env: { ...process.env, npm_config_cache: join(temp, "npm-cache") },
			},
		);
		const packed = JSON.parse(stdout)[0];
		const files = new Set<string>(
			packed.files.map((entry: { path: string }) => entry.path),
		);
		assert(files.has("BUNDLE-PROVENANCE.json"));
		for (const [path, expected] of Object.entries({
			...provenance.assets,
			...provenance.outputs,
		})) {
			assert(files.has(path), `${path} missing from npm pack`);
			assert.equal(
				createHash("sha256")
					.update(await readFile(join(temp, path)))
					.digest("hex"),
				expected,
			);
		}
		for (const name of ["agent", "api", "fullstack", "todo"]) {
			const path = `patterns/starter/cli/${name}/project/.gitignore.tpl`;
			assert(files.has(path), `${path} missing from npm pack`);
			assert.equal(
				await readFile(join(temp, path), "utf8"),
				await readFile(join(root, "packages/core/patterns", path), "utf8"),
			);
		}
	} finally {
		await rm(temp, { recursive: true, force: true });
	}
}, 60_000);

it("rejects unreviewed external imports, computed imports, asset roots, and license changes", async () => {
	const temp = await mkdtemp(join(tmpdir(), "hobo-cli-contract-"));
	const source = join(temp, "source");
	const output = join(temp, "output");
	try {
		await mkdir(source);
		await mkdir(join(output, "dist"), { recursive: true });
		await cp(join(root, "LICENSE"), join(source, "LICENSE"));
		await cp(
			join(root, "pnpm-workspace.yaml"),
			join(source, "pnpm-workspace.yaml"),
		);
		for (const name of [
			"cd-core",
			"cli-shell",
			"app-loader",
			"app-scaffold",
			"deployment-client",
			"app-build",
			"codegen",
			"commands",
			"control-plane",
			"data-cqrs",
			"economics-pricing",
			"manifest-bindings",
			"manifest-capability",
			"manifest-declaration",
			"manifest-plan",
			"manifest-profiles",
			"manifest-request",
			"patterns",
			"runtime-componentize",
		]) {
			const dir = packageDirForName(`@hobo/${name}`, root);
			assert.ok(dir, `no workspace package for @hobo/${name}`);
			const from = join(root, dir);
			const to = join(source, dir);
			await mkdir(to, { recursive: true });
			await cp(join(from, "package.json"), join(to, "package.json"));
			await cp(join(from, "dist"), join(to, "dist"), { recursive: true });
			if (name !== "control-plane")
				await cp(join(from, "LICENSE"), join(to, "LICENSE"));
		}
		for (const name of ["grounding", "training"]) {
			const from = join(root, "external/ts-autocode/packages", name);
			const to = join(source, "external/ts-autocode/packages", name);
			await mkdir(to, { recursive: true });
			await cp(join(from, "package.json"), join(to, "package.json"));
			await cp(join(from, "dist"), join(to, "dist"), { recursive: true });
		}
		await cp(
			join(root, "external/ts-autocode/LICENSE"),
			join(source, "external/ts-autocode/LICENSE"),
		);
		const entry = join(source, "packages/core/commands/dist/index.js");
		const entryOriginal = await readFile(entry, "utf8");
		await writeFile(entry, `import "unreviewed-dependency";\n${entryOriginal}`);
		await assert.rejects(
			bundleCliSdk(output, source),
			/unexpected external imports/,
		);
		await writeFile(
			entry,
			`import "@hobo/secrets-locators/github-app";\n${entryOriginal}`,
		);
		await assert.rejects(
			bundleCliSdk(output, source),
			/unsupported workspace import: @hobo\/secrets-locators\/github-app/u,
		);
		await writeFile(entry, entryOriginal);
		const input = join(source, "packages/data/cqrs/dist/index.js");
		const inputOriginal = await readFile(input, "utf8");
		await writeFile(
			input,
			`${inputOriginal}\nexport const unsafeLoader = () => import(globalThis.unreviewed);\n`,
		);
		await assert.rejects(
			bundleCliSdk(output, source),
			/source contract changed/,
		);
		await writeFile(
			input,
			`${inputOriginal}\nexport const unknownRoot = import.meta.url;\n`,
		);
		await assert.rejects(
			bundleCliSdk(output, source),
			/source contract changed/,
		);
		await writeFile(input, inputOriginal);
		const loader = join(source, "packages/core/app-loader/dist/loader.js");
		const loaderOriginal = await readFile(loader, "utf8");
		await writeFile(
			loader,
			`${loaderOriginal}\nexport const extraLoader = (absolute) => import(pathToFileURL(absolute).href);\n`,
		);
		await assert.rejects(
			bundleCliSdk(output, source),
			/source contract changed/,
		);
		await writeFile(loader, loaderOriginal);
		const componentize = join(
			source,
			"packages/runtime/componentize/dist/real-componentize.js",
		);
		const componentizeOriginal = await readFile(componentize, "utf8");
		await writeFile(
			componentize,
			componentizeOriginal.replace(
				'const COMPONENTIZE_JS_SPECIFIER = "@bytecodealliance/componentize-js";',
				'const COMPONENTIZE_JS_SPECIFIER = "unexpected-package";',
			),
		);
		await assert.rejects(
			bundleCliSdk(output, source),
			/componentize specifier changed/,
		);
		await writeFile(componentize, componentizeOriginal);
		await writeFile(
			join(source, "packages/data/cqrs/LICENSE"),
			"not the reviewed license\n",
		);
		await assert.rejects(bundleCliSdk(output, source), /license changed/);
	} finally {
		await rm(temp, { recursive: true, force: true });
	}
}, 60_000);
