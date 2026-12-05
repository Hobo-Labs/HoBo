import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { join } from "node:path";
import { buildSync } from "esbuild";
import { rewriteStagedSdkDirectory } from "./rewrite-sdk-specifiers.mts";

type Manifest = {
	name: string;
	dependencies?: Record<string, string>;
	imports?: Record<string, string>;
};

export function prepareYardContractSdkManifest<T extends Manifest>(
	manifest: T,
): T {
	const dependencies = { ...manifest.dependencies };
	if (dependencies["@hobo/yards"] !== "workspace:*")
		throw new Error(`${manifest.name} requires the Yard contract`);
	if (
		manifest.name === "@hobo/iac-alchemy" ||
		manifest.name === "@hobo/economics-broker"
	)
		dependencies["@hobo/stations"] = dependencies["@hobo/yards"];
	delete dependencies["@hobo/yards"];
	if (manifest.name === "@hobo/stations") {
		if (dependencies["@hobo/economics-broker"] !== "workspace:*")
			throw new Error("Station requires the Broker policies");
		delete dependencies["@hobo/economics-broker"];
		dependencies["@hobo/economics-pricing"] = "workspace:*";
		return {
			...manifest,
			dependencies,
			imports: {
				...manifest.imports,
				"#station-broker": "./dist/station-broker.js",
			},
		};
	}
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

export function bundleStationBrokerSdk(staged: string, broker: string): void {
	buildSync({
		stdin: {
			contents: `export { parseDeliveryPolicy } from "./dist/policies.js";\nexport { scopedBudgetSignalUpdate } from "./dist/budget-signal-admission.js";`,
			resolveDir: broker,
			loader: "js",
		},
		outfile: join(staged, "dist/station-broker.js"),
		platform: "node",
		format: "esm",
		target: "node22",
		bundle: true,
		treeShaking: true,
		external: ["@hobo/core", "@hobo/economics-pricing"],
	});
	rewriteStagedSdkDirectory(join(staged, "dist"), {
		"@hobo/economics-broker": "#station-broker",
	});
}
