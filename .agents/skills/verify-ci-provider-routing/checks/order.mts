import assert from "node:assert/strict";
import { selectProvider } from "../../../../packages/internal/providers/ci/gh-actions/src/provider-routing.ts";
import {
	parseProviderSettings,
	updateProviderSettings,
} from "../../../../packages/internal/providers/ci/gh-actions/src/provider-settings.ts";
import {
	buildRunnerIntegration,
	RUNNER_INTEGRATION_PROVIDERS,
} from "../../../../packages/internal/providers/ci/gh-actions/src/runner-integrations.ts";

const run = {
	id: 81,
	repository: {
		id: 10,
		private: true,
		owner: { type: "Organization" as const },
	},
};
const entries = RUNNER_INTEGRATION_PROVIDERS.map((key) => {
	const integration = { ...buildRunnerIntegration(key), enabled: true };
	const policy = updateProviderSettings(
		parseProviderSettings(),
		JSON.stringify({
			integration,
			routing: {
				...(integration.provider === "jog"
					? {
							repositoryAccess: [
								{
									provider: "jog",
									label: integration.runsOn[0],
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
				priority: 10,
				repositoryIds: [10],
				publicRepositories: false,
			},
		}),
	).routing[0];
	assert(policy);
	return { integration, policy };
});
let checked = 0;
for (const left of entries)
	for (const right of entries) {
		if (left === right) continue;
		for (const priority of [1, 10, 999])
			for (const platform of ["linux-x64", "linux-arm64"])
				for (const mask of [0, 1, 2, 3]) {
					const first = { ...left.integration, enabled: !!(mask & 1) };
					const second = { ...right.integration, enabled: !!(mask & 2) };
					const eligible = (entry: typeof first) =>
						entry.enabled &&
						(entry.provider === "flamewill") === (platform === "linux-arm64");
					const preferLeft =
						priority < 10 || (priority === 10 && first.id < second.id);
					const expected = (
						preferLeft ? [first, second] : [second, first]
					).find(eligible);
					const result = selectProvider(
						{
							integrations: [second, first],
							routing: [{ ...left.policy, priority }, right.policy],
							disconnected: [],
						},
						run,
						"org/repo",
						new URLSearchParams({ platform }),
						[],
						{ nowMs: Date.parse("2026-12-25T00:00:00Z") },
					);
					assert.equal(
						result?.provider,
						expected?.provider,
						JSON.stringify({
							left: first.provider,
							right: second.provider,
							mask,
							priority,
							platform,
						}),
					);
					checked++;
				}
	}
console.log(
	"PASS",
	checked,
	"ordered provider pairs, priorities, pauses and architectures",
);
