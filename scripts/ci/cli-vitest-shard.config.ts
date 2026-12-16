import { defineConfig, mergeConfig } from "vitest/config";
import cli from "../../apps/cli/vitest.config.js";
import { DurationBasedSequencer } from "./cli-shard-by-duration.js";
import { CLI_BUILD_TEST } from "./workspace-test-durations.mts";

class CliSequencer extends DurationBasedSequencer {
	protected override exclusiveFile = CLI_BUILD_TEST;
}

export default mergeConfig(
	cli,
	defineConfig({
		test: { sequence: { sequencer: CliSequencer } },
	}),
);
