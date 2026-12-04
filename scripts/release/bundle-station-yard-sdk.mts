import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { join } from "node:path";
import { buildSync } from "esbuild";

type Manifest = { name: string; dependencies?: Record<string, string> };

export function prepareYardContractSdkManifest<T extends Manifest>(
	manifest: T,
): T {
	const dependencies = { ...manifest.dependencies };
	if (dependencies["@hobo/yards"] !== "workspace:*")
		throw new Error(`${manifest.name} requires the Yard contract`);
	if (manifest.name === "@hobo/iac-alchemy")
		dependencies["@hobo/stations"] = dependencies["@hobo/yards"];
	delete dependencies["@hobo/yards"];
	return { ...manifest, dependencies };
}

export function bundleStationYardSdk(staged: string, workspace: string): void {
	const source = join(workspace, "dist/yard");
	const output = join(staged, "dist/yard");
	buildSync({
		entryPoints: [`${source}.js`],
		outfile: `${output}.js`,
		platform: "node",
		format: "esm",
		target: "node22",
		bundle: true,
		treeShaking: true,
		sourcemap: true,
		sourcesContent: false,
		external: ["@hobo/core", "@hobo/bindles", "effect"],
	});
	const require = createRequire(import.meta.url);
	const generator = require.resolve(
		"dts-bundle-generator/dist/bin/dts-bundle-generator.js",
	);
	execFileSync(
		process.execPath,
		[
			generator,
			"--silent",
			"--no-check",
			"--export-referenced-types=false",
			"--project",
			join(workspace, "tsconfig.json"),
			"--out-file",
			`${output}.d.ts`,
			"--external-imports",
			"@hobo/core",
			"@hobo/bindles",
			"effect",
			"--external-inlines",
			"@hobo/yards",
			"@hobo/camps",
			"--",
			`${source}.d.ts`,
		],
		{ cwd: workspace, stdio: "inherit" },
	);
}
