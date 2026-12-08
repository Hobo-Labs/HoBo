import { fileURLToPath } from "node:url";
export default {
	test: {
		setupFiles: [fileURLToPath(new URL("../../../../test/setup/install-sqlite-provider.ts", import.meta.url))],
		experimental: { fsModuleCache: true }, include: [
			"test/fleet-start-hook-receipt.test.ts",
			"test/strict-github-assignment.test.ts",
			"test/fleet-start-handler.test.ts",
			"test/fleet-start-handler-integration.test.ts",
			"test/http-handler.test.ts",
			"test/service.test.ts",
		],
		maxWorkers: 1,
		fileParallelism: false,
	},
};