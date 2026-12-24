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
	"scripts/test/fixtures/fail-open-decision",
	"scripts/test/fixtures/fleet-vocabulary",
	"scripts/test/fixtures/interactive-package-manager-spawn",
	"scripts/test/fixtures/partial-order",
	"scripts/test/fixtures/real-time-race-in-test",
	"scripts/test/fixtures/require-isolated-git-fixture",
	"scripts/test/fixtures/require-process-group-guard",
	"scripts/test/fixtures/tagged-digest-image",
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

const literal = (text: string): string =>
	text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
const alternatives = (items: readonly string[]): string =>
	items.map(literal).join("|");
const extensions = NOT_LINTED_FILES.filter((file) => file.startsWith("*."));
const files = NOT_LINTED_FILES.filter((file) => !file.startsWith("*."));
const NOT_LINTED = new RegExp(
	[
		`^(?:${alternatives(NOT_LINTED_PATHS)})/`,
		`(?:^|/)(?:${alternatives(NOT_LINTED_DIRECTORIES)})/`,
		`(?:${alternatives(extensions.map((file) => file.slice(1)))})$`,
		`(?:^|/)(?:${alternatives(files)})$`,
	].join("|"),
	"u",
);

export function isLinted(file: string): boolean {
	return !NOT_LINTED.test(file);
}

const OXLINT_SOURCE = /\.(?:[cm]?[jt]s|[jt]sx|astro|vue|svelte)$/u;
export const BIOME_CONFIG = /(?:^|\/)biome\.jsonc?$/u;

const BIOME_SOURCE =
	/\.(?:[cm]?[jt]s|[jt]sx|jsonc|css|graphql|gql|html|astro|vue|svelte|svg)$/u;

export function oxlintSelects(file: string): boolean {
	return OXLINT_SOURCE.test(file) && isLinted(file);
}
export function biomeSelects(file: string): boolean {
	return BIOME_SOURCE.test(file) && isLinted(file);
}
