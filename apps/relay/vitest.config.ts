import { repoPath } from "@hobo/repo-root";
import { defineConfig } from "vitest/config";
import { capVitestWorkers } from "../../vitest.config.ts";

const isolated = [
	"test/entry-composition.test.ts",
	"test/entry.test.ts",
	"test/queue-deployment.test.ts",
	"test/queue-redelivery.test.ts",
	"test/relay-bindle.test.ts",
	"test/relay-setup.test.ts",
	"test/sandbox-proxy-vm-entry.test.ts",
	"test/stateless-relay.test.ts",
	"test/turbo-ci-cli-args.test.ts",
];

export default defineConfig({
	test: {
		globalSetup: [repoPath(import.meta.url, "test/setup/hobo-test-homes.ts")],
		setupFiles: [
			repoPath(import.meta.url, "test/setup/install-sqlite-provider.ts"),
		],
		environment: "node",
		projects: [
			{
				extends: true,
				test: { name: "isolated", isolate: true, include: isolated },
			},
			{
				extends: true,
				test: {
					name: "shared",
					isolate: false,
					include: ["test/**/*.test.ts", "contracts/**/*.test.ts"],
					exclude: isolated,
				},
			},
		],
		maxWorkers: capVitestWorkers(undefined),
	},
});
