import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { defaultShards, type LintEngine } from "./lint-cache.mts";
import { isLinted } from "./lint-scope.mts";

const OXLINT_SOURCE = /\.(?:[cm]?[jt]s|[jt]sx|astro|vue|svelte)$/u;
const BIOME_PROJECT_SCOPE =
	/"domains"|noPrivateImports|noImportCycles|noUnresolvedImports|noFloatingPromises|noMisusedPromises|noUndeclaredDependencies|noDeprecatedImports/u;

const BIOME_CONFIG = /(?:^|\/)biome\.jsonc?$/u;

const BIOME_SOURCE =
	/\.(?:[cm]?[jt]s|[jt]sx|jsonc|css|graphql|gql|html|astro|vue|svelte|svg)$/u;

const UNIX_FINDING = /^(.+?):\d+:\d+: /u;
const GITHUB_FINDING = /^::(?:error|warning) [^:]*?file=([^,:]+)/u;
const OXLINT_SUMMARY = /^\d+ problems?$/mu;
const BIOME_SUMMARY = /Some errors were emitted while running checks/u;

function findingsByFile(pattern: RegExp, root?: string) {
	return (output: string): ReadonlyMap<string, string> => {
		const findings = new Map<string, string>();
		for (const line of output.split(/\r?\n/u)) {
			const reported = pattern.exec(line)?.[1];
			if (reported === undefined) continue;
			const file = (
				root !== undefined && path.isAbsolute(reported)
					? path.relative(root, reported)
					: reported
			)
				.split(path.sep)
				.join("/");
			findings.set(file, `${findings.get(file) ?? ""}${line}\n`);
		}
		return findings;
	};
}

export function slopEngine(
	oxlint: string,
	files: readonly string[],
): LintEngine {
	return {
		name: "slop",
		fingerprintFiles: [
			"oxlint.config.ts",
			".gitignore",
			"node_modules/oxlint/package.json",
			"node_modules/@oxlint/plugins/package.json",
			...files.filter((file) => file.startsWith("tools/oxlint/")),
		],
		selects: (file) => OXLINT_SOURCE.test(file) && isLinted(file),
		crossFile: false,
		shards: defaultShards(),
		command: (files) => [
			oxlint,
			"--format=unix",
			"--threads=1",
			"--deny-warnings",
			"--no-error-on-unmatched-pattern",
			...files,
		],
		findingsByFile: findingsByFile(UNIX_FINDING),
		completed: (status, output) =>
			status === 0 || (status === 1 && OXLINT_SUMMARY.test(output)),
	};
}

export function biomeEngine(
	root: string,
	files: readonly string[],
): LintEngine {
	const biome = path.join(root, "node_modules", ".bin", "biome");
	const configs = files.filter((file) => BIOME_CONFIG.test(file));
	const projectScoped = configs.some((config) => {
		const absolute = path.join(root, config);
		return (
			existsSync(absolute) &&
			BIOME_PROJECT_SCOPE.test(readFileSync(absolute, "utf8"))
		);
	});
	const common = [
		"--files-ignore-unknown=true",
		"--no-errors-on-unmatched",
		"--max-diagnostics=none",
		"--error-on-warnings",
	];
	return {
		name: "biome",
		fingerprintFiles: [
			...configs,
			".editorconfig",
			"node_modules/@biomejs/biome/package.json",
		],
		selects: (file) => BIOME_SOURCE.test(file) && isLinted(file),
		crossFile: projectScoped,
		shards: 1,
		command: (files) => [
			biome,
			"check",
			"--reporter=github",
			...common,
			...files,
		],
		findingsByFile: findingsByFile(GITHUB_FINDING, root),
		completed: (status, output) =>
			status === 0 || (status === 1 && BIOME_SUMMARY.test(output)),
	};
}

export const ENGINES = new Map([
	[
		"slop",
		(root: string, files: readonly string[]) =>
			slopEngine(path.join(root, "node_modules", ".bin", "oxlint"), files),
	],
	["biome", biomeEngine],
]);
