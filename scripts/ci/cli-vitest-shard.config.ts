import { defineConfig, mergeConfig } from "vitest/config";
import cli from "../../apps/cli/vitest.config.js";
import { DurationBasedSequencer } from "./cli-shard-by-duration.js";

export default mergeConfig(
	cli,
	defineConfig({
		test: { sequence: { sequencer: DurationBasedSequencer } },
	}),
);
