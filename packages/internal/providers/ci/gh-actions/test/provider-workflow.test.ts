import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";
import { extraPlatforms, labelChoices } from "../src/provider-access.js";
import { selectProvider } from "../src/provider-routing.js";
import {
	parseProviderSettings,
	updateProviderSettings,
} from "../src/provider-settings.js";
import { providerWorkflow } from "../src/provider-workflow.js";
import {
	buildRunnerIntegration,
	RUNNER_INTEGRATION_PROVIDERS,
} from "../src/runner-integrations.js";
import { loadPackagePact, pactWorlds } from "./support/pact-world.js";

it("runs the generated Actions step and hands the verified label to the dependent job", async () => {
	const url = "https://relay.example/ci/providers/route";
	const { jobs } = parse(
		providerWorkflow.replace("RELAY_ORIGIN", "https://relay.example"),
	);
	const step = jobs.route.steps[0];
	expect(jobs.route.permissions).toEqual({ "id-token": "write" });
	expect(jobs.route.outputs.runner).toBe("${{ steps.hobo.outputs.runner }}");
	expect(jobs.build.needs).toBe("route");
	expect(jobs.build["runs-on"]).toBe("${{ needs.route.outputs.runner }}");
	const output: Record<string, string> = {};
	const worlds = pactWorlds();
	const pact = loadPackagePact("provider-routing.pact.json");
	const run = async (status: number) => {
		const world = worlds.open({
			...pact,
			interactions: pact.interactions.filter(
				(item) => item.response.status === status,
			),
		});
		return runInNewContext(
			`(async()=>{${z.string().parse(step.with.script)}})()`,
			{
				process: {
					env: {
						...step.env,
						HOBO_PROVIDER: "depot",
						HOBO_LABEL: "depot-ubuntu-24.04",
					},
				},
				URL,
				AbortSignal,
				core: {
					getIDToken: async (audience: string) => {
						expect(audience).toBe(url);
						return "workflow";
					},
					setOutput: (key: string, label: string) => {
						output[key] = label;
					},
				},
				fetch: world.fetchImpl,
			},
		);
	};
	await expect(run(409)).rejects.toThrow();
	expect(output).toEqual({});
	await run(200);
	expect(output).toEqual({ runner: "depot-ubuntu-24.04" });
	worlds.assertHonoured();
});
it("accepts the provider page's size choices and routes additional platform labels", () => {
	for (const key of RUNNER_INTEGRATION_PROVIDERS) {
		for (const label of labelChoices(key))
			expect(buildRunnerIntegration(key, { runsOn: [label] }).runsOn).toEqual([
				label,
			]);
		for (const [platform, labels] of Object.entries(extraPlatforms(key))) {
			const settings = updateProviderSettings(
				parseProviderSettings(),
				JSON.stringify({
					integration: { ...buildRunnerIntegration(key), enabled: true },
					routing: {
						repositoryIds: [11],
						priority: 5,
						publicRepositories: false,
						primaryLabels: false,
						additionalLabels: labels,
						repositoryAccess:
							key === "jog"
								? labels.map((label) => ({
										provider: key,
										label,
										repository: "org/repo",
										visibility: "private",
										ownerType: "organization",
										observedAt: "2026-12-26T00:00:00Z",
										installed: true,
										repositorySelected: true,
										enabled: true,
										previouslyPublic: false,
										waitlisted: false,
										creditsAvailable: true,
										sizeAvailable: true,
										runnerGroup: { repositories: "all", workflows: "all" },
									}))
								: undefined,
					},
				}),
			);
			for (const label of labels) {
				const result = selectProvider(
					settings,
					{
						id: 10,
						repository: {
							id: 11,
							private: true,
							owner: { type: "Organization" },
						},
					},
					"org/repo",
					new URLSearchParams({ platform, label }),
					[],
					{ nowMs: Date.parse("2026-12-26T00:00:01Z") },
				);
				expect(result).toEqual({ provider: key, runner: label, platform });
			}
		}
	}
});

it("binds custom Tuist profiles to the saved platform and provider", () => {
	const configure = (key: "tuist" | "depot", label: string) =>
		updateProviderSettings(
			parseProviderSettings(),
			JSON.stringify({
				integration: { ...buildRunnerIntegration(key), enabled: true },
				routing: {
					repositoryIds: [11],
					priority: 1,
					publicRepositories: false,
					primaryLabels: false,
					tuistProfile: { platform: "macos-arm64", label },
				},
			}),
		);
	const label = "tuist-xcode-26-4";
	expect(() => configure("depot", label)).toThrow();
	for (const value of [
		"self-hosted",
		"tuist-linux",
		"tuist-macos",
		"tuist-foo/bar",
	])
		expect(() => configure("tuist", value)).toThrow();
	const settings = configure("tuist", label);
	const route = (platform: string) =>
		selectProvider(
			settings,
			{
				id: 10,
				repository: { id: 11, private: true, owner: { type: "Organization" } },
			},
			"org/repo",
			new URLSearchParams({ platform }),
		);
	expect(route("macos-arm64")?.runner).toBe(label);
	expect(route("linux-x64")).toBeUndefined();
});
