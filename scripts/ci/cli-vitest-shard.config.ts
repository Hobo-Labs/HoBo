import { defineConfig, mergeConfig } from "vitest/config";
import cli from "../../apps/cli/vitest.config.js";
import { DurationBasedCliSequencer } from "./cli-shard-by-duration.js";

export default mergeConfig(
	cli,
	defineConfig({
		test: { sequence: { sequencer: DurationBasedCliSequencer } },
	}),
);
