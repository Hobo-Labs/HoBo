import { execFileSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build, type Plugin } from "esbuild";

const repoRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));

export const CLI_ENTRIES = [
	"apps/cli/dist/bin/hobo.js",
	"apps/cli/dist/bin/hobo-mcp.js",
];

export const WORKER_ENTRIES = [
	"apps/cli/dist/local-deployment-worker.js",
	"packages/runtime/local/dist/eventstore/storage-worker.js",
	"apps/ci/dist/isolated-owner-fetch-child.js",
];

export const EXTERNAL = [
	"@effect/platform-bun",
	"@effect/platform-bun/*",
	"react-devtools-core",
	"@bitwarden/sdk-napi*",
	"*.node",
	"esbuild",
];

export const OPTIONAL_EXTERNAL = new Set([
	"@effect/platform-bun",
	"react-devtools-core",
]);

export const REQUIRED_AT_RUNTIME = {
	typescript: "packages/ci/agent",
	tsx: "apps/cli",
	"@number0/iroh": "packages/fleet/p2p",
	"@bytecodealliance/jco": "packages/runtime/wasm",
} as const;

function optionalVersion(
	name: string,
	fromDirectory: string,
): string | undefined {
	try {
		return installedVersion(name, fromDirectory);
	} catch {
		return undefined;
	}
}

export function packageName(specifier: string): string {
	const parts = specifier.split("/");
	return specifier.startsWith("@")
		? parts.slice(0, 2).join("/")
		: (parts[0] ?? specifier);
}

function installedVersion(name: string, fromDirectory: string): string {
	const require = createRequire(join(repoRoot, fromDirectory, "package.json"));
	let directory = dirname(require.resolve(name));
	for (;;) {
		const manifest = join(directory, "package.json");
		if (existsSync(manifest)) {
			const parsed = JSON.parse(readFileSync(manifest, "utf8")) as {
				name?: string;
				version?: string;
			};
			if (parsed.name === name && parsed.version) return parsed.version;
		}
		const parent = dirname(directory);
		if (parent === directory)
			throw new Error(`cannot find the installed version of ${name}`);
		directory = parent;
	}
}

const BUNDLE_ROOT = "__hoboBundleRoot";

const BANNER = [
	"import{createRequire as __hoboCreateRequire}from'node:module';",
	"import{fileURLToPath as __hoboFileURLToPath}from'node:url';",
	"import{dirname as __hoboDirname}from'node:path';",
	"const require=__hoboCreateRequire(import.meta.url);",
	"const __filename=__hoboFileURLToPath(import.meta.url);",
	"const __dirname=__hoboDirname(__filename);",
].join("");

export function workspaceModulePath(
	file: string,
	root = repoRoot,
): string | undefined {
	const path = relative(root, file);
	if (path.startsWith("..") || path.split("/").includes("node_modules"))
		return undefined;
	return path;
}

export function rewriteImportMeta(source: string, path: string): string {
	return source.replaceAll(
		"import.meta.url",
		`new URL(${JSON.stringify(path)},${BUNDLE_ROOT}).href`,
	);
}

function bundleRootBanner(outdir: string, file: string): string {
	const up = relative(dirname(file), outdir) || ".";
	return `const ${BUNDLE_ROOT}=new URL(${JSON.stringify(`${up}/`)},import.meta.url);`;
}

const workspaceUrls: Plugin = {
	name: "hobo-workspace-urls",
	setup(context) {
		context.onLoad({ filter: /\.js$/ }, (args) => {
			const path = workspaceModulePath(args.path);
			if (path === undefined) return undefined;
			const source = readFileSync(args.path, "utf8");
			if (!source.includes("import.meta.url")) return undefined;
			return { contents: rewriteImportMeta(source, path), loader: "js" };
		});
	},
};

interface ShippedPackage {
	readonly directory: string;
	readonly files: readonly string[];
}

export function shippedFiles(
	directory: string,
	root = repoRoot,
): ShippedPackage {
	const manifest = JSON.parse(
		readFileSync(join(root, directory, "package.json"), "utf8"),
	) as { files?: string[] };
	const files = (manifest.files ?? []).filter(
		(file) =>
			file !== "dist" &&
			!file.startsWith("dist/") &&
			existsSync(join(root, directory, file)),
	);
	const dist = join(root, directory, "dist");
	for (const asset of ["client"])
		if (existsSync(join(dist, asset))) files.push(`dist/${asset}`);
	return { directory, files };
}

function packageOf(file: string): string {
	let directory = dirname(resolve(repoRoot, file));
	while (!existsSync(join(directory, "package.json")))
		directory = dirname(directory);
	return relative(repoRoot, directory);
}

function directorySize(path: string): number {
	const stat = statSync(path);
	if (!stat.isDirectory()) return stat.size;
	return readdirSync(path).reduce(
		(total, entry) => total + directorySize(join(path, entry)),
		0,
	);
}

export async function bundleHoboCli(outdir: string): Promise<{
	bytes: number;
	dependencies: Record<string, string>;
	files: number;
	packages: number;
}> {
	rmSync(outdir, { recursive: true, force: true });
	const entries = [...CLI_ENTRIES, ...WORKER_ENTRIES].filter((entry) =>
		existsSync(join(repoRoot, entry)),
	);
	const result = await build({
		absWorkingDir: repoRoot,
		entryPoints: entries,
		outbase: repoRoot,
		outdir,
		bundle: true,
		splitting: true,
		minify: true,
		format: "esm",
		platform: "node",
		target: "node24",
		legalComments: "none",
		external: EXTERNAL,
		metafile: true,
		write: false,
		logLevel: "error",
		plugins: [workspaceUrls],
	});
	for (const output of result.outputFiles) {
		mkdirSync(dirname(output.path), { recursive: true });
		const banner = `${BANNER}${bundleRootBanner(outdir, output.path)}`;
		const text = output.text.startsWith("#!")
			? output.text.replace(/^(#![^\n]*\n)/u, `$1${banner}`)
			: `${banner}${output.text}`;
		writeFileSync(output.path, text);
	}
	const packages = new Set(
		Object.keys(result.metafile.inputs)
			.map((input) => workspaceModulePath(resolve(repoRoot, input)))
			.filter((path) => path !== undefined)
			.map(packageOf),
	);
	for (const directory of packages) {
		const shipped = shippedFiles(directory);
		for (const file of shipped.files)
			cpSync(join(repoRoot, directory, file), join(outdir, directory, file), {
				recursive: true,
			});
		cpSync(
			join(repoRoot, directory, "package.json"),
			join(outdir, directory, "package.json"),
		);
	}
	const dependencies = new Map<string, string>();
	for (const [file, output] of Object.entries(result.metafile.outputs))
		for (const imported of output.imports)
			if (
				imported.external &&
				!isBuiltin(imported.path) &&
				!/^[./]/u.test(imported.path)
			) {
				const name = packageName(imported.path);
				if (OPTIONAL_EXTERNAL.has(name) || dependencies.has(name)) continue;
				const importer = Object.keys(output.inputs).find((input) =>
					readFileSync(resolve(repoRoot, input), "utf8").includes(
						imported.path,
					),
				);
				const from = importer
					? relative(repoRoot, dirname(resolve(repoRoot, importer)))
					: relative(repoRoot, dirname(resolve(repoRoot, file)));
				const version = optionalVersion(name, from);
				if (version !== undefined) dependencies.set(name, version);
			}
	for (const [name, from] of Object.entries(REQUIRED_AT_RUNTIME))
		dependencies.set(name, installedVersion(name, from));
	writeFileSync(
		join(outdir, "package.json"),
		`${JSON.stringify(
			{
				name: "hobo-cli-bundle",
				private: true,
				type: "module",
				bin: {
					hobo: "apps/cli/dist/bin/hobo.js",
					"hobo-mcp": "apps/cli/dist/bin/hobo-mcp.js",
				},
				dependencies: Object.fromEntries([...dependencies].sort()),
			},
			null,
			2,
		)}\n`,
	);
	return {
		bytes: directorySize(outdir),
		dependencies: Object.fromEntries(dependencies),
		files: result.outputFiles.length,
		packages: packages.size,
	};
}

if (
	process.argv[1] &&
	resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
	const outdir = resolve(
		process.argv.slice(2).find((arg) => !arg.startsWith("--")) ??
			join(repoRoot, "node_modules/.cache/hobo-cli-bundle"),
	);
	const summary = await bundleHoboCli(outdir);
	if (process.argv.includes("--install"))
		execFileSync(
			"npm",
			["install", "--omit=dev", "--no-audit", "--no-fund", "--loglevel=error"],
			{ cwd: outdir, stdio: "inherit" },
		);
	console.log(
		`hobo CLI bundle: ${(summary.bytes / 1e6).toFixed(1)} MB, ${summary.files} files from ${summary.packages} workspace packages at ${relative(process.cwd(), outdir) || "."}`,
	);
}
