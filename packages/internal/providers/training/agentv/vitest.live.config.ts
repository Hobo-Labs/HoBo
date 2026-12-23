import { defineConfig } from "vitest/config";

if (!process.env.HOBO_TRAINING_LIVE_BASE_URL) {
	throw new Error(
		"set HOBO_TRAINING_LIVE_BASE_URL to an OpenAI-compatible server",
	);
}

export default defineConfig({
	test: {
		environment: "node",
		include: ["acceptance/**/*.live.test.ts"],
	},
});
