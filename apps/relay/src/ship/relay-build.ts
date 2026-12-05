export const RELAY_BUILD_SETTINGS = Object.freeze({
	installCommand: "pnpm install --frozen-lockfile --ignore-scripts",
	buildCommand:
		"cd ../.. && pnpm exec turbo run build --filter=@hobo/relay... --concurrency=1",
});
