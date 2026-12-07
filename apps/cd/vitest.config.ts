import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		isolate: false,
		include: ["test/**/*.test.ts"],
		exclude: [...configDefaults.exclude, "**/*.deep.test.ts"],
	},
});
