import { repoPath } from "@hobo/repo-root";
import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		globalSetup: [repoPath(import.meta.url, "test/setup/hobo-test-homes.ts")],
		isolate: false,
		execArgv: "Suspending" in WebAssembly ? [] : ["--experimental-wasm-jspi"],
		setupFiles: [
			repoPath(import.meta.url, "test/setup/install-sqlite-provider.ts"),
		],
		testTimeout: Number(process.env.HOBO_TEST_TIMEOUT ?? 10_000),
		hookTimeout: Number(process.env.HOBO_TEST_TIMEOUT ?? 10_000),
		server: {
			deps: {
				external: [
					/examples\/try-site\/apps\//u,
					/\/node_modules\/(?:.*\/)?typescript\/lib\/typescript\.js$/,
				],
			},
		},
	},
});
