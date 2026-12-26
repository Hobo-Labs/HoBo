import {
	stepKey as catalogStepKey,
	defineRunnerOrder as defineOrder,
	relayInputs as inputsOf,
	runnerLabelForSize as labelForSize,
	runnerOrderOrDefault as orderOrDefault,
	parseRunnerOrder as parseOrder,
	isProviderLabel as providerLabel,
	runnerProviderOfLabel as providerOfLabel,
	type RunnerProviderEntry,
	type RunnerStepCatalog,
	resolveAutoInputs as resolveInputs,
	relayRouteRequest as routeRequest,
} from "@hobo/ci-core/runner-order";
import { githubMachineTypes } from "./machine-catalog.js";
import {
	HOSTED_RUNNER_PROVIDERS,
	providerAccess,
	RELAYRUNNER_OBSERVED_AT,
	RELAYRUNNER_SOURCE,
} from "./relayrunner.js";

export { githubMachineTypes };

import { JOG_LABEL, runnerAccessPolicies } from "./access-policies.js";

export { providerAccess } from "./relayrunner.js";
export { HOSTED_RUNNER_PROVIDERS, JOG_LABEL, runnerAccessPolicies };
export type HostedRunnerProvider = (typeof HOSTED_RUNNER_PROVIDERS)[number];

export const RUNNER_STEP_KEYS = [
	"fleet",
	"machine",
	"github",
	...HOSTED_RUNNER_PROVIDERS,
] as const;
export type RunnerStepKey = (typeof RUNNER_STEP_KEYS)[number];

const HOSTED: ReadonlySet<string> = new Set(HOSTED_RUNNER_PROVIDERS);

export function runnerStepKey(text: string): RunnerStepKey | undefined {
	return RUNNER_STEP_KEYS.find((key) => key === text);
}

export function isHostedRunnerProvider(
	key: RunnerStepKey,
): key is HostedRunnerProvider {
	return HOSTED.has(key);
}

const OBSERVED_AT = "2026-11-16";

function hostedRunner(
	key: HostedRunnerProvider,
	displayName: string,
	sizes: RunnerProviderEntry["sizes"],
): [HostedRunnerProvider, RunnerProviderEntry] {
	return [
		key,
		{
			accessPolicy: runnerAccessPolicies[key],
			displayName,
			labelPrefixes: [`${key}-`],
			sizes,
			publicRepositories: providerAccess[key][1] === "private" ? "no" : "yes",
			source: RELAYRUNNER_SOURCE,
			observedAt: RELAYRUNNER_OBSERVED_AT,
		},
	];
}

function runnerSizes(
	label: (vcpus: number) => string,
	sizes = [2, 4, 8, 16],
): RunnerProviderEntry["sizes"] {
	return sizes.map((vcpus) => ({ vcpus, label: label(vcpus) }));
}

export function jogLabel(vcpus: number) {
	return vcpus === 2 ? "jog" : `jog-${vcpus}vcpu`;
}

export const RUNNER_PROVIDER_CATALOG: ReadonlyMap<
	HostedRunnerProvider,
	RunnerProviderEntry
> = new Map<HostedRunnerProvider, RunnerProviderEntry>([
	[
		"jog",
		{
			accessPolicy: runnerAccessPolicies.jog,
			displayName: "Jog (UseJog)",
			labelPrefixes: ["jog-"],
			acceptsLabel: (label) => JOG_LABEL.test(label),
			sizes: [2, 4, 8, 16, 32].map((vcpus) => ({
				vcpus,
				label: jogLabel(vcpus),
			})),
			publicRepositories: "opt-in",
			source: "https://usejog.com/docs/runners/",
			observedAt: "2026-12-14",
		},
	],
	[
		"blacksmith",
		{
			accessPolicy: runnerAccessPolicies.blacksmith,
			displayName: "Blacksmith",
			labelPrefixes: ["blacksmith-"],
			sizes: [2, 4, 8, 16, 32].map((vcpus) => ({
				vcpus,
				label: `blacksmith-${vcpus}vcpu-ubuntu-2404`,
			})),
			publicRepositories: "yes",
			source: "https://docs.blacksmith.sh/blacksmith-runners/overview",
			observedAt: OBSERVED_AT,
		},
	],
	[
		"depot",
		{
			accessPolicy: runnerAccessPolicies.depot,
			displayName: "Depot",
			labelPrefixes: ["depot-"],
			sizes: [2, 4, 8, 16, 32, 64].map((vcpus) => ({
				vcpus,
				label:
					vcpus === 2 ? "depot-ubuntu-24.04" : `depot-ubuntu-24.04-${vcpus}`,
			})),
			publicRepositories: "opt-in",
			source: "https://depot.dev/docs/github-actions/runner-types",
			observedAt: OBSERVED_AT,
		},
	],
	[
		"namespace",
		{
			accessPolicy: runnerAccessPolicies.namespace,
			displayName: "Namespace",
			labelPrefixes: ["nscloud-", "namespace-profile-"],
			sizes: [2, 4, 8, 16, 32].map((vcpus) => ({
				vcpus,
				label: `nscloud-ubuntu-24.04-amd64-${vcpus}x${vcpus * 2}`,
			})),
			publicRepositories: "unstated",
			source:
				"https://namespace.so/docs/reference/github-actions/runner-configuration",
			observedAt: OBSERVED_AT,
		},
	],
	[
		"warpbuild",
		{
			accessPolicy: runnerAccessPolicies.warpbuild,
			displayName: "WarpBuild",
			labelPrefixes: ["warp-"],
			sizes: [2, 4, 8, 16, 32].map((vcpus) => ({
				vcpus,
				label: `warp-ubuntu-2404-x64-${vcpus}x`,
			})),
			publicRepositories: "opt-in",
			source: "https://www.warpbuild.com/docs/ci/public-repos",
			observedAt: "2026-12-14",
		},
	],
	[
		"ubicloud",
		{
			accessPolicy: runnerAccessPolicies.ubicloud,
			displayName: "Ubicloud",
			labelPrefixes: ["ubicloud-"],
			sizes: [2, 4, 8, 16, 30].map((vcpus) => ({
				vcpus,
				label: `ubicloud-standard-${vcpus}`,
			})),
			publicRepositories: "unstated",
			source: "https://ubicloud.com/docs/about/pricing.md",
			observedAt: OBSERVED_AT,
		},
	],
	[
		"boat",
		{
			accessPolicy: runnerAccessPolicies.boat,
			displayName: "Boat",
			labelPrefixes: ["boat-"],

			sizes: [{ vcpus: 4, label: "boat" }],
			publicRepositories: "opt-in",
			source: "https://docs.boat.dev/pricing.md",
			observedAt: "2026-11-09",
		},
	],
	[
		"runs-on",
		{
			accessPolicy: runnerAccessPolicies["runs-on"],
			displayName: "RunsOn",
			labelPrefixes: ["runs-on=", "runs-on/"],
			sizes: [2, 4, 8, 16, 32, 48, 64].map((vcpus) => ({
				vcpus,
				label: `runs-on={run}/runner=${vcpus}cpu-linux-x64`,
			})),
			publicRepositories: "unstated",
			source: "https://runs-on.com/docs/runners/platforms/linux/",
			observedAt: OBSERVED_AT,
		},
	],
	hostedRunner(
		"starsling",
		"StarSling",
		runnerSizes((n) => `starsling-ubuntu-24.04-${n}`),
	),
	hostedRunner(
		"monkci",
		"Monk CI",
		runnerSizes((n) => `monkci-ubuntu-24.04-${n}`, [2, 4, 8, 16, 32]),
	),
	hostedRunner("runloft", "Runloft", [
		{ vcpus: 2, label: "runloft-ubuntu-24.04" },
		{ vcpus: 4, label: "runloft-ubuntu-24.04-4cpu" },
	]),
	hostedRunner("latchkey", "Latchkey", [
		{ vcpus: 2, label: "latchkey-small" },
		{ vcpus: 4, label: "latchkey-medium" },
		{ vcpus: 8, label: "latchkey-large" },
		{ vcpus: 16, label: "latchkey-xlarge" },
	]),
	hostedRunner(
		"berrybox",
		"BerryBox",
		runnerSizes((n) => `berrybox-${n}vcpu-ubuntu-2404`),
	),
	hostedRunner("celesto", "Celesto", [{ vcpus: 2, label: "celesto-standard" }]),
	hostedRunner("instabox", "InstaBox", [
		{ vcpus: 4, label: "instabox-medium" },
		{ vcpus: 8, label: "instabox-large" },
		{ vcpus: 16, label: "instabox-xlarge" },
		{ vcpus: 32, label: "instabox-2xlarge" },
	]),
	hostedRunner("lizard", "Lizard", [
		{ vcpus: 2, label: "lizard-small-ubuntu-2404" },
		{ vcpus: 4, label: "lizard-medium-ubuntu-2404" },
		{ vcpus: 8, label: "lizard-large-ubuntu-2404" },
		{ vcpus: 16, label: "lizard-big-ubuntu-2404" },
	]),
	hostedRunner(
		"groundbox",
		"Groundbox",
		runnerSizes((n) => `groundbox-${n}vcpu-ubuntu-2404`),
	),
	hostedRunner(
		"checklane",
		"Checklane",
		runnerSizes((n) => `checklane-${n}vcpu-ubuntu-2404`),
	),
	hostedRunner(
		"avrea",
		"Avrea",
		runnerSizes((n) => `avrea-ubuntu-24.04-${n}-vcpu`, [2, 4, 8, 16, 32]),
	),
	hostedRunner("luxor", "Luxor", [
		{ vcpus: 2, label: "luxor-ubuntu-small-2c-4g" },
		{ vcpus: 4, label: "luxor-ubuntu-medium-4c-8g" },
		{ vcpus: 8, label: "luxor-ubuntu-large-8c-16g" },
		{ vcpus: 16, label: "luxor-ubuntu-large-plus-16c-32g" },
	]),
	hostedRunner(
		"flamewill",
		"FlameWill",
		runnerSizes((n) => `flamewill-${n}vcpu-${n * 4}gb-ubuntu-2404`),
	),
	hostedRunner("homemade", "Homemade", [
		{ vcpus: 2, label: "homemade-tiny" },
		{ vcpus: 4, label: "homemade-small" },
		{ vcpus: 8, label: "homemade-medium" },
		{ vcpus: 16, label: "homemade-large" },
	]),
	hostedRunner("heaven", "Heaven", [
		{ vcpus: 2, label: "heaven-small" },
		{ vcpus: 4, label: "heaven-medium" },
		{ vcpus: 8, label: "heaven-large" },
	]),
	hostedRunner("tuist", "Tuist", [{ vcpus: 2, label: "tuist-linux" }]),
]);

export const GITHUB_HOSTED_SIZES: readonly Readonly<{
	vcpus: number;
	label: string;
}>[] = [{ vcpus: 2, label: "ubuntu-24.04" }];

const GITHUB_HOSTED_LABELS: ReadonlySet<string> = new Set([
	"ubuntu-latest",
	"ubuntu-24.04",
	"ubuntu-22.04",
	"ubuntu-24.04-arm",
	"ubuntu-22.04-arm",
	"windows-latest",
	"windows-2025",
	"windows-2022",
	"windows-11-arm",
	"macos-latest",
	"macos-15",
	"macos-15-intel",
	"macos-14",
	"macos-13",
]);

export function isGithubHostedLabel(label: string): boolean {
	return GITHUB_HOSTED_LABELS.has(label.trim().toLowerCase());
}

export const ANY_MACHINE_LABEL = "self-hosted";
export function machineLabels(
	os: "linux" | "macos" | "windows",
	arch: "x64" | "arm64" | "arm",
): readonly string[] {
	const osLabel =
		os === "linux" ? "Linux" : os === "macos" ? "macOS" : "Windows";
	return [ANY_MACHINE_LABEL, osLabel, arch.toUpperCase()];
}

export const githubRunnerCatalog: RunnerStepCatalog = {
	machineLabels: [ANY_MACHINE_LABEL],
	hosted: RUNNER_PROVIDER_CATALOG,
	machineTypes: githubMachineTypes,
	minutes: {
		key: "github",
		acceptsLabel: isGithubHostedLabel,
		sizes: GITHUB_HOSTED_SIZES,
	},
};

export const defineRunnerOrder = defineOrder.bind(
	undefined,
	githubRunnerCatalog,
);
export const parseRunnerOrder = parseOrder.bind(undefined, githubRunnerCatalog);
export const DEFAULT_RUNNER_ORDER = orderOrDefault(
	githubRunnerCatalog,
	undefined,
);
export function runnerOrderOrDefault(json: string | undefined) {
	return json?.trim() ? parseRunnerOrder(json) : DEFAULT_RUNNER_ORDER;
}
export const stepKey = catalogStepKey.bind(undefined, githubRunnerCatalog);
export const runnerLabelForSize = labelForSize.bind(
	undefined,
	githubRunnerCatalog,
);
export const isProviderLabel = providerLabel.bind(
	undefined,
	githubRunnerCatalog,
);
export const runnerProviderOfLabel = providerOfLabel.bind(
	undefined,
	githubRunnerCatalog,
);
export const relayInputs = inputsOf.bind(undefined, githubRunnerCatalog);
export const relayRouteRequest = routeRequest.bind(
	undefined,
	githubRunnerCatalog,
);
export const resolveAutoInputs = resolveInputs.bind(
	undefined,
	githubRunnerCatalog,
);
export const RELAY_JOB_INPUTS = [...RUNNER_STEP_KEYS, "size", "first"] as const;
