import { spawnSync } from "node:child_process";
import {
	cpSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";

type PackageManifest = {
	name: string;
	dependencies?: Record<string, string>;
	exports?: Record<string, { types?: string; default?: string }>;
};

const bundled = ["economics-backend-routing", "fleet-core"] as const;
export const SQLITE_SDK_BUNDLED_DIRS = {
	"economics-backend-routing": "packages/economics/backend-routing",
	"fleet-core": "packages/fleet/core",
} as const satisfies Readonly<Record<(typeof bundled)[number], string>>;
const forbiddenProviderDependencies = [
	"@alchemy.run/domain",
	"effect",
] as const;
const allowedDependencies = new Set([
	"@hobo/core",
	"@hobo/fleet-core",
	"@bufbuild/protobuf",
]);

export function prepareSqliteSdkManifest(
	manifest: PackageManifest,
	root: string,
): PackageManifest {
	if (manifest.name !== "@hobo/data-eventstore-sqlite") return manifest;
	const entry = manifest.exports?.["."];
	const connection = manifest.exports?.["./connection"];
	const subpaths = Object.keys(manifest.exports ?? {}).filter(
		(key) => key !== "." && key !== "./connection",
	);
	if (
		!entry ||
		!connection ||
		subpaths.length !== 0 ||
		!exportsEntry(entry, "index") ||
		!exportsEntry(connection, "connection")
	) {
		throw new Error("SQLite SDK bundle has an unsupported export map");
	}
	const dependencies = { ...manifest.dependencies };
	for (const name of Object.keys(dependencies)) {
		if (name !== "@hobo/core" && name !== "@hobo/economics-backend-routing") {
			throw new Error(
				`SQLite SDK bundle has unsupported direct dependency ${name}`,
			);
		}
	}
	if (dependencies["@hobo/core"] !== "workspace:*") {
		throw new Error("SQLite SDK bundle requires its expected core dependency");
	}
	if (dependencies["@hobo/economics-backend-routing"] !== "workspace:*") {
		throw new Error(
			"SQLite SDK bundle requires its expected backend-routing dependency",
		);
	}
	delete dependencies["@hobo/economics-backend-routing"];
	let protobuf: string | undefined;
	for (const name of bundled) {
		const pkg: PackageManifest = JSON.parse(
			readFileSync(
				join(root, SQLITE_SDK_BUNDLED_DIRS[name], "package.json"),
				"utf8",
			),
		);
		for (const [dependency, range] of Object.entries(pkg.dependencies ?? {})) {
			if (!allowedDependencies.has(dependency)) {
				throw new Error(
					`SQLite SDK bundle has unsupported dependency ${dependency} in ${name}`,
				);
			}
			if (dependency === "@bufbuild/protobuf") {
				if (protobuf && protobuf !== range)
					throw new Error(
						"SQLite SDK bundle has incompatible protobuf versions",
					);
				protobuf = range;
			}
		}
	}
	if (!protobuf)
		throw new Error("SQLite SDK bundle is missing its protobuf dependency");
	dependencies["@bufbuild/protobuf"] = protobuf;
	return {
		...manifest,
		exports: { ".": entry, "./connection": connection },
		dependencies,
	};
}

function exportsEntry(
	entry: { types?: string; default?: string },
	name: string,
): boolean {
	return (
		entry.types === `./dist/${name}.d.ts` &&
		entry.default === `./dist/${name}.js` &&
		Object.keys(entry).sort().join(",") === "default,types"
	);
}

function declarationFiles(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return declarationFiles(path);
		return entry.name.endsWith(".d.ts") ? [path] : [];
	});
}

export function bundleSqliteSdk(
	staging: string,
	source: string,
	root: string,
): void {
	const output = join(staging, "dist");
	const vendor = join(output, "_vendor");
	for (const name of bundled) {
		const src = join(root, SQLITE_SDK_BUNDLED_DIRS[name]);
		const target = join(vendor, name);
		for (const file of declarationFiles(join(src, "dist"))) {
			const destination = join(target, relative(join(src, "dist"), file));
			mkdirSync(dirname(destination), { recursive: true });
			cpSync(file, destination);
		}
		cpSync(join(src, "LICENSE"), join(staging, `LICENSE.${name}`));
	}
	for (const file of declarationFiles(output)) {
		let contents = readFileSync(file, "utf8");
		for (const name of bundled) {
			let target = relative(dirname(file), join(vendor, name, "index.js"));
			if (!target.startsWith(".")) target = `./${target}`;
			contents = contents.replaceAll(`"@hobo/${name}"`, `"${target}"`);
			contents = contents.replaceAll(`'@hobo/${name}'`, `'${target}'`);
			if (contents.includes(`@hobo/${name}/`)) {
				throw new Error(
					`SQLite SDK bundle has an unsupported declaration subpath for ${name}`,
				);
			}
		}
		writeFileSync(file, contents);
	}
	const result = spawnSync(
		"pnpm",
		[
			"exec",
			"esbuild",
			join(source, "dist", "index.js"),
			join(source, "dist", "connection.js"),
			"--bundle",
			"--splitting",
			"--platform=node",
			"--format=esm",
			"--target=node22",
			"--external:@hobo/core",
			"--external:@bufbuild/*",
			...forbiddenProviderDependencies.map((name) => `--external:${name}`),
			`--outdir=${output}`,
			"--entry-names=[name]",
			"--chunk-names=_chunks/[name]-[hash]",
		],
		{ cwd: root, stdio: "inherit" },
	);
	if (result.status !== 0) throw new Error("SQLite SDK bundle failed");
	const emitted = [
		"index.js",
		"connection.js",
		...readdirSync(join(output, "_chunks")).map((name) =>
			join("_chunks", name),
		),
	];
	for (const file of emitted) {
		const bundle = readFileSync(join(output, file), "utf8");
		for (const name of forbiddenProviderDependencies) {
			if (
				bundle.includes(`from "${name}`) ||
				bundle.includes(`require("${name}`)
			)
				throw new Error(
					`SQLite SDK bundle ${file} imports optional peer ${name}`,
				);
		}
	}
}
