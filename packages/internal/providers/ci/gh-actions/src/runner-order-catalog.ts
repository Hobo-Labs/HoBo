import {
	type HostedRunnerProvider,
	RUNNER_PROVIDER_CATALOG as providers,
} from "@hobo/ci-runner-catalog/runner-order-catalog";

export * from "@hobo/ci-runner-catalog/runner-order-catalog";

export const HOSTED_RUNNER_PROVIDERS = [
	"blacksmith",
	"depot",
	"namespace",
	"warpbuild",
	"ubicloud",
	"boat",
	"runs-on",
] as const satisfies readonly HostedRunnerProvider[];

const published = new Set<HostedRunnerProvider>(HOSTED_RUNNER_PROVIDERS);
export const RUNNER_PROVIDER_CATALOG = new Map(
	[...providers].filter(([provider]) => published.has(provider)),
);
export const RUNNER_STEP_KEYS = [
	"fleet",
	"machine",
	"github",
	...HOSTED_RUNNER_PROVIDERS,
] as const;
export const RELAY_JOB_INPUTS = [...RUNNER_STEP_KEYS, "size", "first"] as const;
