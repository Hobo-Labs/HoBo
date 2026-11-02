#!/usr/bin/env node
/**
 * Stage a publishable npm package from a built workspace package.
 *
 *   node --experimental-strip-types scripts/release/stage-npm-package.mts \
 *     --kind cli --out .release/cli [--tag cli-v0.1.0]
 *   node --experimental-strip-types scripts/release/stage-npm-package.mts \
 *     --kind pwa --out .release/pwa [--tag pwa-v0.1.0]
 *
 * cli: packs packages/hobo with every reachable `@hobo/*` workspace package
 *      bundled (bundleDependencies); third-party deps are declared with the
 *      versions the workspace already pins. Published as `@hobo-labs/cli`
 *      (bins `hobo`, `hobo-mcp`).
 * pwa: copies the built Pages site (site/dist) as `@hobo-labs/pwa`.
 *
 * `--version` overrides the version (prereleases: `<v>-next.<run>`).
 * `--tag` must match the staged version (OpenPacker pattern), so a tag can
 * never publish a different version than package.json says.
 */
import { execFileSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";

const REPO = "https://github.com/Hobo-Labs/HoBo";
const SEMVER = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
const ROOT = resolve(import.meta.dirname, "..", "..");

const manifestSchema = z.object({
	name: z.string(),
	version: z.string(),
	description: z.string().optional(),
	dependencies: z.record(z.string(), z.string()).optional(),
});

function readManifest(dir: string) {
	return manifestSchema.parse(
		JSON.parse(readFileSync(join(dir, "package.json"), "utf8")),
	);
}

export function assertTagMatches(
	tag: string | undefined,
	prefix: string,
	version: string,
): void {
	if (tag === undefined || tag === "") return;
	const expected = `${prefix}-v${version}`;
	if (tag !== expected)
		throw new Error(
			`tag ${tag} does not match package version (expected ${expected})`,
		);
}

/** Map workspace package name to its directory (via pnpm's node_modules links). */
function workspaceDir(from: string, name: string): string | undefined {
	const dir = join(from, "node_modules", name);
	return existsSync(join(dir, "package.json")) ? dir : undefined;
}

/** Third-party deps reachable through `@hobo/*` workspace deps, first pin wins. */
export function collectExternalDeps(entryDir: string): Map<string, string> {
	const external = new Map<string, string>();
	const seen = new Set<string>();
	const queue = [entryDir];
	while (queue.length > 0) {
		const dir = queue.shift();
		if (dir === undefined || seen.has(dir)) continue;
		seen.add(dir);
		for (const [name, range] of Object.entries(
			readManifest(dir).dependencies ?? {},
		)) {
			if (range.startsWith("workspace:")) {
				const next = workspaceDir(dir, name);
				if (next !== undefined) queue.push(next);
				continue;
			}
			if (!external.has(name)) external.set(name, range);
		}
	}
	return external;
}

/** Workspace `@hobo/*` package dirs reachable from `entryDir` (excluding it). */
export function collectWorkspaceDirs(entryDir: string): Map<string, string> {
	const found = new Map<string, string>();
	const queue = [entryDir];
	const seen = new Set<string>();
	while (queue.length > 0) {
		const dir = queue.shift();
		if (dir === undefined || seen.has(dir)) continue;
		seen.add(dir);
		for (const [name, range] of Object.entries(
			readManifest(dir).dependencies ?? {},
		)) {
			if (!range.startsWith("workspace:")) continue;
			const next = workspaceDir(dir, name);
			if (next === undefined)
				throw new Error(`workspace dep ${name} is not linked from ${dir}`);
			const real = realpathSync(next);
			found.set(name, real);
			queue.push(real);
		}
	}
	return found;
}

const packFileSchema = z.array(
	z.object({ files: z.array(z.object({ path: z.string() })) }),
);

/** Files `npm pack` would include for a package (honours `files` / .npmignore). */
function packedFiles(dir: string): string[] {
	const json = execFileSync(
		"npm",
		["pack", "--dry-run", "--json", "--ignore-scripts"],
		{
			cwd: dir,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		},
	);
	return packFileSchema
		.parse(JSON.parse(json))
		.flatMap((entry) => entry.files.map((file) => file.path));
}

function copyPacked(from: string, to: string): void {
	for (const file of packedFiles(from)) {
		mkdirSync(dirname(join(to, file)), { recursive: true });
		cpSync(join(from, file), join(to, file));
	}
}

/**
 * `@hobo/*` is somebody else's npm scope, so internal packages are never
 * resolved from the registry: each one is copied into the tarball as a
 * bundled dependency with its `dependencies` stripped, and every third-party
 * dependency is declared once on `@hobo-labs/cli` instead.
 */
function stageCli(
	out: string,
	tag: string | undefined,
	versionOverride: string | undefined,
): void {
	const pkgDir = join(ROOT, "packages", "hobo");
	const own = readManifest(pkgDir);
	const version = versionOverride ?? own.version;
	assertTagMatches(tag, "cli", version);
	const deps = collectExternalDeps(pkgDir);
	const internal = collectWorkspaceDirs(pkgDir);
	copyPacked(pkgDir, out);
	for (const [name, dir] of internal) {
		const target = join(out, "node_modules", name);
		copyPacked(dir, target);
		const manifestPath = join(target, "package.json");
		const bundled = z
			.record(z.string(), z.unknown())
			.parse(JSON.parse(readFileSync(manifestPath, "utf8")));
		const {
			dependencies: _deps,
			devDependencies: _dev,
			peerDependencies: _peer,
			scripts: _scripts,
			...rest
		} = bundled;
		writeFileSync(manifestPath, `${JSON.stringify(rest, null, "\t")}\n`);
	}
	const internalNames = [...internal.keys()].sort();
	const manifest = {
		name: "@hobo-labs/cli",
		version,
		description: "HoBo CLI: `hobo` and `hobo-mcp`.",
		license: "MIT",
		type: "module",
		bin: { hobo: "./dist/bin/hobo.js", "hobo-mcp": "./dist/bin/hobo-mcp.js" },
		files: ["dist", "wit", "LICENSE", "CI.md", "README.md", "node_modules"],
		engines: { node: ">=22" },
		repository: {
			type: "git",
			url: `git+${REPO}.git`,
			directory: "packages/hobo",
		},
		homepage: "https://hobo-labs.github.io/HoBo/",
		bugs: { url: `${REPO}/issues` },
		publishConfig: { access: "public" },
		dependencies: Object.fromEntries([
			...[...deps.entries()].sort(([a], [b]) => a.localeCompare(b)),
			...internalNames.map((name) => [
				name,
				readManifest(internal.get(name) ?? "").version,
			]),
		]),
		bundleDependencies: internalNames,
	};
	writeFileSync(
		join(out, "package.json"),
		`${JSON.stringify(manifest, null, "\t")}\n`,
	);
}

function stagePwa(
	out: string,
	tag: string | undefined,
	versionOverride: string | undefined,
): void {
	const siteDir = join(ROOT, "site");
	const own = readManifest(siteDir);
	const version = versionOverride ?? own.version;
	assertTagMatches(tag, "pwa", version);
	const dist = join(siteDir, "dist");
	if (!existsSync(join(dist, "index.html")))
		throw new Error("site/dist missing: build the site first");
	cpSync(dist, join(out, "dist"), { recursive: true });
	cpSync(join(ROOT, "LICENSE"), join(out, "LICENSE"));
	const manifest = {
		name: "@hobo-labs/pwa",
		version,
		description:
			"HoBo web app (static PWA build served at https://hobo-labs.github.io/HoBo/).",
		license: "MIT",
		files: ["dist", "LICENSE"],
		repository: { type: "git", url: `git+${REPO}.git`, directory: "site" },
		homepage: "https://hobo-labs.github.io/HoBo/",
		publishConfig: { access: "public" },
	};
	writeFileSync(
		join(out, "package.json"),
		`${JSON.stringify(manifest, null, "\t")}\n`,
	);
}

async function main(): Promise<void> {
	const { values } = parseArgs({
		options: {
			kind: { type: "string" },
			out: { type: "string" },
			tag: { type: "string" },
			version: { type: "string" },
		},
	});
	const kind = z.enum(["cli", "pwa"]).parse(values.kind);
	const out = resolve(values.out ?? join(".release", kind));
	rmSync(out, { recursive: true, force: true });
	mkdirSync(out, { recursive: true });
	const version =
		values.version === undefined
			? undefined
			: z.string().regex(SEMVER).parse(values.version);
	if (kind === "cli") stageCli(out, values.tag, version);
	else stagePwa(out, values.tag, version);
	process.stdout.write(`${out}\n`);
}

if (import.meta.main) await main();
