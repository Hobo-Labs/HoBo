import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { leavePackageSuiteToWorkspaceTests } from "../../../../scripts/lib/package-suite.mts";

leavePackageSuiteToWorkspaceTests("WEBHOOK_INBOX_VERIFY_PACKAGE_ROOT");
const root =
	process.env.WEBHOOK_INBOX_VERIFY_PACKAGE_ROOT ?? path.resolve("packages/internal/ci/core");
const config = fileURLToPath(new URL("../models/vitest.config.mts", import.meta.url));
const vitest = path.resolve("node_modules/vitest/vitest.mjs");
const result = spawnSync(
	process.execPath,
	[vitest, "run", "test/webhook-inbox.property.test.ts", "test/sqlite-store.test.ts", "--root", root, "--config", config, "--maxWorkers=1", "--no-file-parallelism"],
	{ stdio: "inherit" },
);
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);
