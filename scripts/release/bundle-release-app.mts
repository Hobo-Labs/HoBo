import { spawnSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import type { Metafile, Plugin } from "esbuild";

export type ReleaseAppBundle = Readonly<{
	keep: readonly string[];
	lazy: readonly string[];
	omit: readonly string[];
}>;

export type BundledEntry = Readonly<{ name: string; entrypoint: string }>;

const STORE = join("node_modules", ".pnpm");
const UNRESOLVED_PROBE = Symbol("unresolved-probe");
const BUNDLE_DIR = "bundle";
export const COMPILE_CACHE_DIR = ".node-compile-cache";
export const RELEASE_IMAGE_UID = 1000;
const BANNER = [
	'import{createRequire as __hoboCreateRequire}from"node:module";',
	'import{fileURLToPath as __hoboFileUrlToPath}from"node:url";',
	'import{dirname as __hoboDirname}from"node:path";',
	"const require=__hoboCreateRequire(import.meta.url);",
	'const __hoboAppRoot=new URL("../",import.meta.url);',
].join("");

export function bundledEntrypoint(name: string): string {
	return `${BUNDLE_DIR}/${name}.js`;
}

export function isOwnPackageFile(rel: string): boolean {
	return rel.startsWith("dist/") || rel.includes("/node_modules/@hobo/");
}

export function shipsBesideBundle(rel: string, bundled: boolean): boolean {
	if (bundled || /\.map$|(?:^|\/)dist\/.*\.d\.[cm]?ts$/u.test(rel))
		return false;
	if (isOwnPackageFile(rel)) return true;
	return !/\.(m?[jt]sx?|c[jt]s|md|markdown)$/iu.test(rel);
}

export function rebaseModulePaths(source: string, rel: string): string {
	const contents = source.replace(/^#![^\n]*/u, "");
	const usesMeta = contents.includes("import.meta.url");
	if (!usesMeta && !/\b__(dirname|filename)\b/u.test(contents)) return contents;
	const original = `new URL(${JSON.stringify(rel)}, __hoboAppRoot).href`;
	return [
		`var __hoboOriginalUrl = ${original};`,
		"var __filename = __hoboFileUrlToPath(__hoboOriginalUrl);",
		"var __dirname = __hoboDirname(__filename);",
		usesMeta
			? contents.replaceAll("import.meta.url", "__hoboOriginalUrl")
			: contents,
	].join("\n");
}

const LAZY_NAMESPACE = "hobo-lazy-package";

export function lazyPackageModule(name: string): string {
	return `let loaded;\nmodule.exports = Object.create(new Proxy({}, { get: (_target, key) => (loaded ??= require(${JSON.stringify(name)}))[key] }));\n`;
}

export function omittedPackageModule(name: string): string {
	return `module.exports = Object.create(new Proxy({}, { get: (_target, key) => { if (key === "__esModule" || typeof key === "symbol") return undefined; throw new Error(${JSON.stringify(`${name} is not shipped in this image`)}); } }));\n`;
}

const lazyPackagesPlugin = (
	lazyNames: readonly string[],
	omitNames: readonly string[],
): Plugin => ({
	name: "hobo-lazy-packages",
	setup(context) {
		const lazy = new Set(lazyNames);
		const omit = new Set(omitNames);
		context.onResolve({ filter: /^[^./]/ }, (args) =>
			(lazy.has(args.path) || omit.has(args.path)) &&
			args.namespace !== LAZY_NAMESPACE
				? {
						path: args.path,
						namespace: LAZY_NAMESPACE,
						pluginData: args.resolveDir,
					}
				: undefined,
		);
		context.onLoad({ filter: /.*/, namespace: LAZY_NAMESPACE }, (args) => ({
			contents: omit.has(args.path)
				? omittedPackageModule(args.path)
				: lazyPackageModule(args.path),
			loader: "js",
			resolveDir: args.pluginData,
		}));
	},
});

const rebasePlugin = (appDir: string): Plugin => ({
	name: "hobo-rebase-module-paths",
	setup(context) {
		context.onResolve({ filter: /^[^./]/ }, async (args) => {
			if (args.pluginData === UNRESOLVED_PROBE) return undefined;
			const resolved = await context.resolve(args.path, {
				kind: args.kind,
				resolveDir: args.resolveDir,
				importer: args.importer,
				pluginData: UNRESOLVED_PROBE,
			});
			return resolved.errors.length > 0
				? { path: args.path, external: true }
				: undefined;
		});
		context.onLoad({ filter: /\.(m?js|cjs)$/ }, (args) => ({
			contents: rebaseModulePaths(
				readFileSync(args.path, "utf8"),
				relative(appDir, args.path),
			),
			loader: "js",
			resolveDir: dirname(args.path),
		}));
	},
});

function packagesWithNativeAddons(appDir: string): string[] {
	const store = join(appDir, STORE);
	const names = new Set<string>();
	for (const entry of readdirSync(store)) {
		const modules = join(store, entry, "node_modules");
		for (const name of packageNames(modules)) {
			const dir = join(modules, name);
			if (lstatSync(dir).isSymbolicLink()) continue;
			if (hasNativeAddon(dir)) names.add(name);
		}
	}
	return [...names].sort();
}

function hasNativeAddon(dir: string): boolean {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.isFile() && entry.name.endsWith(".node")) return true;
		if (
			entry.isDirectory() &&
			entry.name !== "node_modules" &&
			hasNativeAddon(join(dir, entry.name))
		)
			return true;
	}
	return false;
}

function packageNames(modules: string): string[] {
	if (!existsSync(modules)) return [];
	return readdirSync(modules)
		.filter((name) => !name.startsWith("."))
		.flatMap((name) =>
			name.startsWith("@")
				? readdirSync(join(modules, name)).map((scoped) => `${name}/${scoped}`)
				: [name],
		);
}

export function externalPackageName(specifier: string): string | undefined {
	if (specifier.startsWith(".") || specifier.startsWith("node:"))
		return undefined;
	const parts = specifier.split("/");
	return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

function importedExternals(metafile: Metafile): Set<string> {
	const names = new Set<string>();
	for (const output of Object.values(metafile.outputs))
		for (const imported of output.imports)
			if (imported.external) {
				const name = externalPackageName(imported.path);
				if (name !== undefined) names.add(name);
			}
	return names;
}

function storeEntry(store: string, packageDir: string): string {
	return relative(store, realpathSync(packageDir)).split("/")[0] ?? "";
}

function locatePackage(appDir: string, name: string): string | undefined {
	const top = join(appDir, "node_modules", name);
	if (existsSync(top)) return top;
	const store = join(appDir, STORE);
	return readdirSync(store)
		.map((entry) => join(store, entry, "node_modules", name))
		.find((dir) => existsSync(dir) && !lstatSync(dir).isSymbolicLink());
}

function copyExternalClosure(
	fullApp: string,
	slimApp: string,
	roots: readonly string[],
): number {
	const store = join(fullApp, STORE);
	const seen = new Set<string>();
	const pending: string[] = [];
	const visit = (dir: string) => {
		const entry = storeEntry(store, dir);
		if (seen.has(entry)) return;
		seen.add(entry);
		pending.push(entry);
	};
	const located = new Map<string, string>();
	for (const name of roots) {
		const dir = locatePackage(fullApp, name);
		if (dir === undefined) continue;
		located.set(name, dir);
		visit(dir);
	}
	for (let entry = pending.pop(); entry !== undefined; entry = pending.pop()) {
		const modules = join(store, entry, "node_modules");
		for (const name of packageNames(modules)) {
			const dir = join(modules, name);
			if (lstatSync(dir).isSymbolicLink() && existsSync(dir)) visit(dir);
		}
	}
	const slimStore = join(slimApp, STORE);
	mkdirSync(slimStore, { recursive: true });
	for (const entry of seen)
		cpSync(join(store, entry), join(slimStore, entry), {
			recursive: true,
			verbatimSymlinks: true,
		});
	for (const [name, dir] of located) {
		const link = join(slimApp, "node_modules", name);
		mkdirSync(dirname(link), { recursive: true });
		symlinkSync(
			relative(
				dirname(link),
				join(slimStore, relative(store, realpathSync(dir))),
			),
			link,
		);
	}
	copyKeptBinShims(fullApp, slimApp, new Set(located.keys()));
	return seen.size;
}

export function binShimTarget(shim: string): string | undefined {
	return /"\$basedir\/\.\.\/([^"]+)"/u.exec(shim)?.[1];
}

export function dropPackageFiles(
	appDir: string,
	drop: readonly string[],
): void {
	const modules = join(appDir, "node_modules");
	for (const path of drop) {
		const parts = path.split("/");
		const nameParts = path.startsWith("@") ? 2 : 1;
		const name = parts.slice(0, nameParts).join("/");
		const dir = locatePackage(appDir, name);
		const target =
			dir === undefined ? undefined : join(dir, ...parts.slice(nameParts));
		if (target === undefined || !existsSync(target))
			throw new Error(`release drop path is not staged: ${path}`);
		rmSync(target, { recursive: true });
	}
	const bin = join(modules, ".bin");
	if (!existsSync(bin)) return;
	for (const name of readdirSync(bin)) {
		const target = binShimTarget(readFileSync(join(bin, name), "utf8"));
		if (target !== undefined && !existsSync(join(modules, target)))
			rmSync(join(bin, name));
	}
}

export function stagePluginClosure(
	deployedApp: string,
	pluginDir: string,
	roots: readonly string[],
): void {
	const missing = roots.filter(
		(name) => locatePackage(deployedApp, name) === undefined,
	);
	if (missing.length > 0)
		throw new Error(
			`plugin roots are not installed in ${deployedApp}: ${missing.join(", ")}`,
		);
	copyExternalClosure(deployedApp, pluginDir, roots);
}

export function binShimPackage(shim: string): string | undefined {
	return /"\$basedir\/\.\.\/((?:@[^/"]+\/)?[^/@"][^/"]*)\//u.exec(shim)?.[1];
}

function copyKeptBinShims(
	fullApp: string,
	slimApp: string,
	kept: ReadonlySet<string>,
): void {
	const bin = join(fullApp, "node_modules", ".bin");
	if (!existsSync(bin)) return;
	for (const name of readdirSync(bin)) {
		const shim = readFileSync(join(bin, name), "utf8");
		const owner = binShimPackage(shim);
		if (owner === undefined || !kept.has(owner)) continue;
		const target = join(slimApp, "node_modules", ".bin", name);
		mkdirSync(dirname(target), { recursive: true });
		cpSync(join(bin, name), target);
	}
}

function copyBesideBundle(
	fullApp: string,
	slimApp: string,
	packageDir: string,
	bundled: ReadonlySet<string>,
): void {
	for (const entry of readdirSync(join(fullApp, packageDir), {
		withFileTypes: true,
	})) {
		const rel = join(packageDir, entry.name);
		if (entry.isDirectory()) {
			if (entry.name !== "node_modules")
				copyBesideBundle(fullApp, slimApp, rel, bundled);
			continue;
		}
		if (!entry.isFile() || !shipsBesideBundle(rel, bundled.has(rel))) continue;
		mkdirSync(join(slimApp, packageDir), { recursive: true });
		cpSync(join(fullApp, rel), join(slimApp, rel));
	}
}

function bundledPackageDirs(metafile: Metafile): Set<string> {
	const dirs = new Set<string>();
	for (const input of Object.keys(metafile.inputs)) {
		const match =
			/^(node_modules\/\.pnpm\/[^/]+\/node_modules\/(?:@[^/]+\/)?[^/]+)\//u.exec(
				input,
			) ?? /^(dist)\//u.exec(input);
		if (match?.[1]) dirs.add(match[1]);
	}
	return dirs;
}

function helpOutput(appDir: string, entrypoint: string): string {
	const result = spawnSync(
		process.execPath,
		["--no-warnings", join(appDir, entrypoint), "--help"],
		{ cwd: dirname(appDir), encoding: "utf8", timeout: 120_000 },
	);
	return `${result.status}\n${result.stdout}\n${result.stderr}`;
}

function relativeSpecifier(from: string, to: string): string {
	const target = relative(dirname(from), to);
	return target.startsWith(".") ? target : `./${target}`;
}

export function entrypointShim(entry: BundledEntry): string {
	const cache = relativeSpecifier(entry.entrypoint, COMPILE_CACHE_DIR);
	const bundle = relativeSpecifier(
		entry.entrypoint,
		bundledEntrypoint(entry.name),
	);
	return [
		'import { enableCompileCache } from "node:module";',
		'import { fileURLToPath } from "node:url";',
		`enableCompileCache({ directory: fileURLToPath(new URL(${JSON.stringify(cache)}, import.meta.url)), portable: true });`,
		`await import(${JSON.stringify(bundle)});`,
		"",
	].join("\n");
}

export function compileCacheForUser(
	name: string,
	builderUid: number,
	imageUid: number,
): string {
	const suffix = `-${builderUid}`;
	return name.endsWith(suffix)
		? `${name.slice(0, -suffix.length)}-${imageUid}`
		: name;
}

function rekeyCompileCache(appDir: string): void {
	const cache = join(appDir, COMPILE_CACHE_DIR);
	if (!existsSync(cache) || process.getuid === undefined) return;
	const builderUid = process.getuid();
	for (const name of readdirSync(cache)) {
		const target = compileCacheForUser(name, builderUid, RELEASE_IMAGE_UID);
		if (target !== name) renameSync(join(cache, name), join(cache, target));
	}
}

function writeEntrypointShims(
	appDir: string,
	entries: readonly BundledEntry[],
): void {
	for (const entry of entries) {
		const shim = join(appDir, entry.entrypoint);
		mkdirSync(dirname(shim), { recursive: true });
		writeFileSync(shim, entrypointShim(entry));
	}
}

export async function bundleReleaseApp(
	appDir: string,
	entries: readonly BundledEntry[],
	config: ReleaseAppBundle,
): Promise<void> {
	const fullApp = `${appDir}.full`;
	rmSync(fullApp, { recursive: true, force: true });
	renameSync(appDir, fullApp);
	try {
		const native = packagesWithNativeAddons(fullApp);
		const { build } = await import("esbuild");
		const result = await build({
			absWorkingDir: fullApp,
			entryPoints: Object.fromEntries(
				entries.map((entry) => [entry.name, entry.entrypoint]),
			),
			bundle: true,
			platform: "node",
			format: "esm",
			target: "node24",
			outdir: join(appDir, BUNDLE_DIR),
			splitting: true,
			chunkNames: "[name]-[hash]",
			metafile: true,
			legalComments: "none",
			minify: true,
			keepNames: true,
			logLevel: "error",
			banner: { js: BANNER },
			external: ["*.node", ...native, ...config.keep],
			plugins: [
				lazyPackagesPlugin(config.lazy, config.omit),
				rebasePlugin(fullApp),
			],
		});
		const bundled = new Set(Object.keys(result.metafile.inputs));
		for (const dir of bundledPackageDirs(result.metafile))
			copyBesideBundle(fullApp, appDir, dir, bundled);
		for (const entry of readdirSync(fullApp))
			if (!["node_modules", "dist", "pnpm-lock.yaml"].includes(entry))
				cpSync(join(fullApp, entry), join(appDir, entry), {
					recursive: true,
					verbatimSymlinks: true,
				});
		const roots = [
			...new Set([...importedExternals(result.metafile), ...config.keep]),
		];
		copyExternalClosure(fullApp, appDir, roots);
		writeEntrypointShims(appDir, entries);
		for (const entry of entries) {
			const expected = helpOutput(fullApp, entry.entrypoint);
			const actual = helpOutput(appDir, entry.entrypoint);
			if (actual !== expected)
				throw new Error(
					`bundled ${entry.name} --help differs from the unbundled app`,
				);
		}
		rekeyCompileCache(appDir);
		rmSync(fullApp, { recursive: true, force: true });
	} catch (error) {
		rmSync(appDir, { recursive: true, force: true });
		renameSync(fullApp, appDir);
		throw error;
	}
}

async function main(): Promise<void> {
	const [appDir, request] = process.argv.slice(2);
	if (!appDir || !request) {
		process.stderr.write(
			"usage: bundle-release-app.mts <app-dir> <{entries, bundle} json>\n",
		);
		process.exit(2);
	}
	const parsed = JSON.parse(request) as {
		entries: BundledEntry[];
		bundle: ReleaseAppBundle;
	};
	await bundleReleaseApp(appDir, parsed.entries, parsed.bundle);
}

if (process.argv[1] === import.meta.filename) await main();
