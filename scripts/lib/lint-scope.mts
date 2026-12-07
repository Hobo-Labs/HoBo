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

const VENDORED = [
	"external",
	"examples/convex-swaghaus",
	"tools/oxlint/anti-slop",
];

const TEST_CORPORA = ["scripts/test/fixtures/fleet-vocabulary"];

const BUILD_OUTPUT_DIRECTORIES = [
	".astro",
	".hobo",
	".wasp",
	"dist",
	"node_modules",
];

const GENERATED_DIRECTORIES = ["_generated", "_generated-assets", "generated"];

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
	"*.json",
];

export const NOT_LINTED_GLOBS: readonly string[] = [
	...NOT_LINTED_PATHS.map((path) => `${path}/**`),
	...NOT_LINTED_DIRECTORIES.map((directory) => `**/${directory}/**`),
	...NOT_LINTED_FILES.map((file) => `**/${file}`),
];

function fileMatches(file: string, pattern: string): boolean {
	if (pattern.startsWith("*.")) return file.endsWith(pattern.slice(1));
	return file === pattern || file.endsWith(`/${pattern}`);
}

export function isLinted(file: string): boolean {
	if (NOT_LINTED_PATHS.some((path) => file.startsWith(`${path}/`)))
		return false;
	const directories = file.split("/").slice(0, -1);
	if (directories.some((part) => NOT_LINTED_DIRECTORIES.includes(part)))
		return false;
	return !NOT_LINTED_FILES.some((pattern) => fileMatches(file, pattern));
}
