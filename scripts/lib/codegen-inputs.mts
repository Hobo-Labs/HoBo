export const CODEGEN_SHARED_PATHS = [
	"tools/cue-ts",
	"tools/schema-tools/package.json",
	"tools/schema-tools/src",
	"buf.gen.yaml",
	"packages/internal/core/kernel/src/cue.ts",
] as const;

export const CODEGEN_VERSION_FILES = [
	"pnpm-lock.yaml",
	"mise.toml",
	"mise.lock",
] as const;
