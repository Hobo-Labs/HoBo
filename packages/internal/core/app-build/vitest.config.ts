import { mergeConfig } from "vitest/config";
import core from "../../../../vitest.core.config.ts";
export default mergeConfig(core, { test: { pool: "forks" } });
