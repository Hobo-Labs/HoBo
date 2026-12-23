import { defineConfig } from "vitest/config";
import { NATIVE_TEST_FILES } from "./vitest.native.config.js";

export default defineConfig({
	test: {
		environment: "node",
		include: ["test/live-*.test.ts"],
		exclude: [...NATIVE_TEST_FILES],
	},
});
