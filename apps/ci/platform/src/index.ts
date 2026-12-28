import {
	githubRunnerCatalog,
	parseRunnerOrder,
	RUNNER_STEP_KEYS,
} from "@hobo/ci-runner-catalog/runner-order";
import { station, stationCapability } from "@hobo-labs/platform-sdk";

export const ciStation = station("hobo-ci", {
	isolation: {},
	capabilities: RUNNER_STEP_KEYS.map((slug) =>
		stationCapability({
			kind: "runtime",
			slug,
			title: githubRunnerCatalog.hosted.get(slug)?.displayName ?? slug,
			provenance: "default",
			required: false,
		}),
	),
});

export const runnerOrder = {
	steps: ciStation.capabilities.map(({ slug }) => ({ key: slug })),
};

parseRunnerOrder(JSON.stringify(runnerOrder));
