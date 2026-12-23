import { defineConfig } from "vitest/config";

export const NATIVE_TEST_FILES = [
	"test/live-machine-supervisor.test.ts",
] as const;

export default defineConfig({
	test: {
		environment: "node",
		include: [...NATIVE_TEST_FILES],
		reporters: ["verbose"],
	},
});
