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
	peerDependencies?: Record<string, string>;
	peerDependenciesMeta?: Record<string, { optional?: boolean }>;
	exports?: Record<string, { types?: string; default?: string }>;
};

const bundled = ["economics-backend-routing", "fleet-core"] as const;
export const SQLITE_SDK_BUNDLED_DIRS = {
	"economics-backend-routing": "packages/economics/backend-routing",
	"fleet-core": "packages/fleet/core",
} as const satisfies Readonly<Record<(typeof bundled)[number], string>>;
const domainPlatformSubpath = "./domain-platform";
const domainPlatformPeers = ["@alchemy.run/domain", "effect"] as const;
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
	const domainPlatform = manifest.exports?.[domainPlatformSubpath];
	const subpaths = Object.keys(manifest.exports ?? {}).filter(
		(key) => key !== ".",
	);
	if (
		!entry ||
		subpaths.some((key) => key !== domainPlatformSubpath) ||
		entry.types !== "./dist/index.d.ts" ||
		entry.default !== "./dist/index.js" ||
		Object.keys(entry).sort().join(",") !== "default,types" ||
		(domainPlatform !== undefined &&
			(domainPlatform.types !== "./dist/domain-platform.d.ts" ||
				domainPlatform.default !== "./dist/domain-platform.js" ||
				Object.keys(domainPlatform).sort().join(",") !== "default,types"))
	) {
		throw new Error("SQLite SDK bundle has an unsupported export map");
	}
	const dependencies = { ...manifest.dependencies };
	const peerDependencies: Record<string, string> = {};
	const peerDependenciesMeta: Record<string, { optional: true }> = {};
	for (const name of domainPlatformPeers) {
		const range = dependencies[name];
		delete dependencies[name];
		if (domainPlatform === undefined) continue;
		if (range === undefined)
			throw new Error(
				`SQLite SDK domain platform requires its ${name} dependency`,
			);
		peerDependencies[name] = range;
		peerDependenciesMeta[name] = { optional: true };
	}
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
			if ((domainPlatformPeers as readonly string[]).includes(dependency))
				continue;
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
	const prepared: PackageManifest = {
		...manifest,
		exports: { ".": entry },
		dependencies,
	};
	if (domainPlatform === undefined) return prepared;
	prepared.exports = { ".": entry, [domainPlatformSubpath]: domainPlatform };
	prepared.peerDependencies = {
		...manifest.peerDependencies,
		...peerDependencies,
	};
	prepared.peerDependenciesMeta = {
		...manifest.peerDependenciesMeta,
		...peerDependenciesMeta,
	};
	return prepared;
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
			"--bundle",
			"--platform=node",
			"--format=esm",
			"--target=node22",
			"--external:@hobo/core",
			"--external:@bufbuild/*",
			...domainPlatformPeers.map((name) => `--external:${name}`),
			`--outfile=${join(output, "index.js")}`,
		],
		{ cwd: root, stdio: "inherit" },
	);
	if (result.status !== 0) throw new Error("SQLite SDK bundle failed");
	const bundle = readFileSync(join(output, "index.js"), "utf8");
	for (const name of domainPlatformPeers) {
		if (bundle.includes(`from "${name}`) || bundle.includes(`require("${name}`))
			throw new Error(`SQLite SDK root bundle imports optional peer ${name}`);
	}
}
