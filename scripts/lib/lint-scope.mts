const AGENT_TOOL_COPIES = [
	".agent",
	".agents",
	".claude",
	".codex",
	".continue",
	".cursor",
	".gemini",
	".github/skills",
	".opencode",
	".pi",
	".roo",
	".windsurf",
];

const TOOL_STATE = [
	".impeccable",
	".optimizexp",
	".serena",
	".tools",
	".worktrees",
	"test/output",
];

const VENDORED = ["external", "tools/oxlint/anti-slop"];

const THIRD_PARTY_DATA = ["apps/ci/src/eff-long-wordlist.ts"];

const TEST_CORPORA = [
	"scripts/test/fixtures/archive-join",
	"scripts/test/fixtures/fleet-vocabulary",
];

const BUILD_OUTPUT_DIRECTORIES = [
	".astro",
	".hobo",
	".wasp",
	"dist",
	"node_modules",
];

const GENERATED_DIRECTORIES = ["_generated", "generated"];

const GENERATED_FILES = ["*.snap", "contracts/api.snapshot.d.ts"];

export const NOT_LINTED_PATHS: readonly string[] = [
	...AGENT_TOOL_COPIES,
	...TOOL_STATE,
	...VENDORED,
	...TEST_CORPORA,
];

export const NOT_LINTED_DIRECTORIES: readonly string[] = [
	...BUILD_OUTPUT_DIRECTORIES,
	...GENERATED_DIRECTORIES,
];

export const NOT_LINTED_FILES: readonly string[] = [
	...GENERATED_FILES,
	...THIRD_PARTY_DATA,
	"*.json",
];

export const NOT_LINTED_GLOBS: readonly string[] = [
	...NOT_LINTED_PATHS.map((path) => `${path}/**`),
	...NOT_LINTED_DIRECTORIES.map((directory) => `**/${directory}/**`),
	...NOT_LINTED_FILES.map((file) => `**/${file}`),
];

const excludedPaths = new Set(NOT_LINTED_PATHS);
const excludedDirectories = new Set(NOT_LINTED_DIRECTORIES);
const excludedExtensions = NOT_LINTED_FILES.filter((pattern) =>
	pattern.startsWith("*."),
).map((pattern) => pattern.slice(1));
const excludedFiles = new Set(
	NOT_LINTED_FILES.filter((pattern) => !pattern.startsWith("*.")),
);

export function isLinted(file: string): boolean {
	if (excludedExtensions.some((extension) => file.endsWith(extension)))
		return false;
	const parts = file.split("/");
	let directory = "";
	for (let index = 0; index < parts.length - 1; index += 1) {
		const part = parts[index] ?? "";
		directory = index === 0 ? part : `${directory}/${part}`;
		if (excludedDirectories.has(part) || excludedPaths.has(directory))
			return false;
	}
	let suffix = file;
	for (;;) {
		if (excludedFiles.has(suffix)) return false;
		const slash = suffix.indexOf("/");
		if (slash === -1) return true;
		suffix = suffix.slice(slash + 1);
	}
}
