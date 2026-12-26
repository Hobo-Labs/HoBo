import assert from "node:assert/strict";
import { providerPageProfiles } from "../../../../packages/internal/providers/ci/gh-actions/src/provider-page.ts";
import { selectProvider } from "../../../../packages/internal/providers/ci/gh-actions/src/provider-routing.ts";
import {
	parseProviderSettings,
	updateProviderSettings,
} from "../../../../packages/internal/providers/ci/gh-actions/src/provider-settings.ts";
import { buildRunnerIntegration } from "../../../../packages/internal/providers/ci/gh-actions/src/runner-integrations.ts";

const platforms = ["linux-x64", "linux-arm64", "windows-x64", "macos-arm64"];
let labels = 0,
	checked = 0;
assert.equal(providerPageProfiles.length, 24);
for (const profile of providerPageProfiles) {
	const provider = profile.provider;
	const main = provider === "flamewill" ? "linux-arm64" : "linux-x64";
	const choices = [
		...profile.labels.map((label) => ({
			label,
			platform: main,
			primary: true,
		})),
		...Object.entries(profile.platforms).flatMap(([platform, names]) =>
			names.map((label) => ({ label, platform, primary: false })),
		),
	];
	for (const choice of choices) {
		labels++;
		const integration = {
			...buildRunnerIntegration(provider, {
				runsOn: [choice.primary ? choice.label : profile.exampleLabel],
			}),
			enabled: true,
		};
		const settings = parseProviderSettings(
			JSON.stringify(
				updateProviderSettings(
					parseProviderSettings(),
					JSON.stringify({
						integration,
						routing: {
							...(integration.provider === "jog"
								? {
										repositoryAccess: [
											{
												provider: "jog",
												label: choice.label,
												repository: "org/repo",
												visibility: "private",
												ownerType: "organization",
												observedAt: "2026-12-25T00:00:00Z",
												installed: true,
												enabled: true,
												repositorySelected: true,
												previouslyPublic: false,
												waitlisted: false,
												creditsAvailable: true,
												sizeAvailable: true,
												runnerGroup: { repositories: "all", workflows: "all" },
											},
										],
									}
								: {}),
							repositoryIds: [101],
							priority: 1,
							publicRepositories: false,
							primaryLabels: choice.primary,
							additionalLabels: choice.primary ? [] : [choice.label],
						},
					}),
				),
			),
		);
		for (const platform of platforms)
			for (const pin of ["", choice.label, "unconfigured"])
				for (const requested of ["", provider, "another"]) {
					const params = new URLSearchParams({ platform });
					if (pin) params.set("label", pin);
					if (requested) params.set("provider", requested);
					const result = selectProvider(
						settings,
						{
							id: 219,
							repository: {
								id: 101,
								private: true,
								owner: { type: "Organization" },
							},
						},
						"org/repo",
						params,
						[],
						{ nowMs: Date.parse("2026-12-25T00:00:00Z") },
					);
					const expected =
						platform === choice.platform &&
						pin !== "unconfigured" &&
						requested !== "another";
					const runner =
						provider === "runs-on"
							? choice.label.replace(/^runs-on-/, "runs-on=219/runner=")
							: choice.label;
					assert.deepEqual(
						result,
						expected ? { provider, runner, platform } : undefined,
						choice.label + " " + params,
					);
					checked++;
				}
	}
}
console.log(
	"PASS",
	labels,
	"dashboard choices,",
	checked,
	"platform and pin combinations",
);
