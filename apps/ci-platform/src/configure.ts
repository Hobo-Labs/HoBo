import {
	ciBudgetPolicy,
	ciRoutingObjective,
	effectiveCiAccount,
	parseConfiguration,
} from "@hobo/ci-core";
import {
	parseCiProjectConfig,
	selectCiEnvironment,
} from "@hobo/ci-gh-actions/project-config";
import { buildRunnerIntegration } from "@hobo/ci-gh-actions/runner-integrations";
import {
	githubCiProviders,
	hostedRunnerAdapters,
} from "@hobo/ci-runner-catalog/provider-contracts";
import { ciStation, runnerOrder } from "./index.js";

export const integrations = ciStation.capabilities.flatMap(({ slug }) => {
	const adapter = hostedRunnerAdapters.get(slug);
	return adapter
		? [{ ...buildRunnerIntegration(adapter.provider), enabled: true }]
		: [];
});

export function configureHostedCi(
	configuration: string,
	accountId: string,
	relayOrigin: string,
) {
	const relay = parseConfiguration(configuration, githubCiProviders);
	const account = relay.accounts.find((entry) => entry.id === accountId);
	if (!account?.offers.length)
		throw new Error("Expected a provisioned CI account with runner offers");
	const common = ciBudgetPolicy(account);
	const providers = account.offers.map((offer) => {
		if (
			!hostedRunnerAdapters.has(offer.provider) &&
			offer.provider !== "github"
		)
			throw new Error("Expected a dedicated GitHub Actions runner account");
		if (
			offer.backend !== "gh-actions" ||
			(offer.enabled && !offer.bridgeAcknowledged)
		)
			throw new Error(
				"Enabled runners require acknowledged GitHub Actions bridge offers",
			);
		return {
			id: offer.id,
			kind: offer.provider,
			connectionRef: offer.providerAccountId,
			runsOn: offer.runsOn,
			enabled: offer.enabled,
		};
	});
	const architecture =
		githubCiProviders.get(providers[0]?.kind ?? "")?.architecture ?? "x64";
	const configured = providers.flatMap((provider) => {
		const adapter = hostedRunnerAdapters.get(provider.kind);
		return adapter
			? [
					{
						...buildRunnerIntegration(adapter.provider, {
							id: provider.id,
							runsOn: [provider.runsOn],
						}),
						enabled: provider.enabled,
					},
				]
			: [];
	});
	const enabled = new Set(
		providers.filter((provider) => provider.enabled).map(({ kind }) => kind),
	);
	if (!enabled.size) throw new Error("No enabled runner offers");
	const project = {
		defaultEnvironment: "ci",
		runnerOrder: {
			steps: runnerOrder.steps.filter(({ key }) => enabled.has(key)),
		},
		integrations: configured,
		environments: {
			ci: {
				relayOrigin,
				jobAdmission: "push",
				engines: ["gh-actions"],
				policy: {
					accountId,
					tenantId: common?.tenantId ?? accountId,
					pool: { label: "hobo", os: "linux", architecture },
					providers,
					budget: {
						scope: "ci-account",
						currency: "USD",
						period: "manual",
						timeZone: "UTC",
						limitMicros: account.budgetMicros,
					},
					budgetPolicy: account.budgetPolicy,
					routing: {
						strategy: ciRoutingObjective(account.routingStrategy),
						noEligibleProvider: "queue",
						unknownAllocation: "zero",
					},
				},
			},
		},
	};
	const json = JSON.stringify(project, null, "\t");
	const parsed = parseCiProjectConfig(json);
	const bound = effectiveCiAccount(
		account,
		selectCiEnvironment(parsed, "ci").policy,
	);
	if (
		bound.offers.some(
			(offer, i) => offer.enabled !== account.offers[i]?.enabled,
		)
	)
		throw new Error("Generated policy does not match provisioned offers");
	return json;
}
