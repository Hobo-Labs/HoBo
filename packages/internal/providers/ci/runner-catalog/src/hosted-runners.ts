import { JOG_LABEL } from "./access-policies.js";
import {
	HOSTED_RUNNER_PROVIDERS,
	type HostedRunnerProvider,
	RUNNER_PROVIDER_CATALOG,
} from "./runner-order.js";

const bridgeLabels = {
	blacksmith: /^blacksmith-(2|4|8|16|32)vcpu-ubuntu-(2204|2404|2604)$/,
	depot: /^depot-ubuntu-(22|24|26)\.04(-(4|8|16|32|64))?$/,
	namespace:
		/^(nscloud-ubuntu-24\.04-amd64-[0-9]+x[0-9]+|namespace-profile-[a-z0-9_.-]+)$/,
	warpbuild: /^warp-ubuntu-(2204|2404|2604|latest)-x64-(2|4|8|16|32)x$/,
	ubicloud: /^ubicloud(-standard-(2|4|8|16|30))?$/,
	boat: /^boat(-(small|large|xlarge))?$/,
	"runs-on": /^runs-on-(2|4|8|16|32|48|64)cpu-linux-x64$/,
	starsling: /^starsling-ubuntu-(22|24|26)\.04(-(2|4|8|16|32))?$/,
	monkci: /^monkci-ubuntu-24\.04-(2|4|8|16|32)$/,
	runloft: /^runloft-ubuntu-24\.04(-4cpu)?$/,
	latchkey: /^latchkey-(small|medium|large|xlarge)$/,
	berrybox: /^berrybox-(2|4|8|16|32)vcpu-ubuntu-2404$/,
	celesto: /^celesto(-[a-z0-9-]+)?$/,
	instabox:
		/^instabox-(small|medium|large|xlarge|2xlarge)(-snapshot-[a-z0-9-]+)?$/,
	lizard: /^lizard-(small|medium|large|big)-ubuntu-2404$/,
	groundbox: /^groundbox(-(2|4|8|16)vcpu(-ubuntu-2404)?)?$/,
	checklane: /^checklane(-(2|4|8|16)vcpu(-ubuntu-2404)?)?$/,
	avrea: /^avrea-ubuntu-24\.04-([1-9]|[12][0-9]|3[0-2])-vcpu(-(8|16)gb)?$/,
	luxor:
		/^luxor-ubuntu-(small-2c-4g|medium-4c-8g|large-8c-16g|large-plus-16c-32g)$/,
	flamewill:
		/^flamewill-(2vcpu-8gb|4vcpu-16gb|8vcpu-32gb|16vcpu-64gb)-ubuntu-2404$/,
	homemade: /^homemade-(nano|tiny|small|medium|large)$/,
	jog: JOG_LABEL,
	heaven: /^heaven-(small|medium|large|(2|4|8|16)vcpu-ubuntu-2404)$/,
	tuist: /^tuist-linux$/,
} satisfies Record<HostedRunnerProvider, RegExp>;

function createHostedRunnerAdapter(provider: HostedRunnerProvider) {
	const entry = RUNNER_PROVIDER_CATALOG.get(provider);
	const size = entry?.sizes[0];
	if (!entry || !size)
		throw new Error(`Missing runner catalog entry for ${provider}`);
	const labelPattern = bridgeLabels[provider];
	const defaultLabel = size.label.replace("runs-on={run}/runner=", "runs-on-");
	if (!labelPattern.test(defaultLabel))
		throw new Error(`Invalid default host for ${provider}`);
	return {
		provider,
		displayName: entry.displayName,
		architecture: provider === "flamewill" ? "arm64" : "x64",
		defaultLabel,
		labelPattern,
		hostLabel(label: string, runId: number | "{0}") {
			if (!labelPattern.test(label))
				throw new Error(`Invalid ${provider} bridge label`);
			return provider === "runs-on"
				? `runs-on=${runId}/runner=${label.slice("runs-on-".length)}`
				: label;
		},
	} as const;
}

export const hostedRunnerAdapters: ReadonlyMap<
	string,
	ReturnType<typeof createHostedRunnerAdapter>
> = new Map(
	HOSTED_RUNNER_PROVIDERS.map((provider) => [
		provider,
		createHostedRunnerAdapter(provider),
	]),
);

export function bridgeRunnerLabel(
	host: { provider: string; runsOn: string },
	runId: number | "{0}",
) {
	return (
		hostedRunnerAdapters.get(host.provider)?.hostLabel(host.runsOn, runId) ??
		host.runsOn
	);
}
