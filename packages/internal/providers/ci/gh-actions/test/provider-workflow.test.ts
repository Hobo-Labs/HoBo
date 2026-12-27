import { runInNewContext } from "node:vm";
import type { RunnerRouteSkip } from "@hobo/ci-core";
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
				);
				expect(result).toEqual({ provider: key, runner: label, platform });
			}
		}
	}
});

it.each(["User", "Organization"] as const)(
	"limits public Jog routing to the selected %s repository and honors revocation",
	(type) => {
		const integration = { ...buildRunnerIntegration("jog"), enabled: true };
		const change = (publicRepositories: boolean) =>
			JSON.stringify({
				integration,
				routing: { repositoryIds: [11], priority: 1, publicRepositories },
			});
		const settings = updateProviderSettings(
			parseProviderSettings(),
			change(true),
		);
		const revoked = updateProviderSettings(settings, change(false));
		const route = (policy: typeof settings, id: number, isPrivate = false) =>
			selectProvider(
				policy,
				{ id: 10, repository: { id, private: isPrivate, owner: { type } } },
				"owner/repo",
				new URLSearchParams({ provider: "jog" }),
			);
		expect(route(settings, 11)).toEqual({
			provider: "jog",
			runner: "jog",
			platform: "linux-x64",
		});
		expect(route(settings, 12)).toBeUndefined();
		expect(route(revoked, 11)).toBeUndefined();
		expect(route(revoked, 11, true)?.provider).toBe("jog");
	},
);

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

it("skips a provider that stopped starting jobs unless nothing else fits", () => {
	const settings = (["depot", "blacksmith"] as const).reduce(
		(current, key, priority) =>
			updateProviderSettings(
				current,
				JSON.stringify({
					integration: { ...buildRunnerIntegration(key), enabled: true },
					routing: {
						repositoryIds: [11],
						priority: priority + 1,
						publicRepositories: false,
					},
				}),
			),
		parseProviderSettings(),
	);
	const route = (...down: string[]) => {
		const passedOver: RunnerRouteSkip[] = [];
		const chosen = selectProvider(
			settings,
			{
				id: 10,
				repository: { id: 11, private: true, owner: { type: "Organization" } },
			},
			"org/repo",
			new URLSearchParams(),
			passedOver,
			(provider) =>
				down.includes(provider)
					? { reason: "provider_unhealthy", detail: "it is down" }
					: undefined,
		);
		return [
			chosen?.provider,
			...passedOver.map(({ key, reason }) => `${key}: ${reason}`),
		];
	};
	expect(route()).toEqual(["depot", "blacksmith: ranked_lower"]);
	expect(route("depot")).toEqual(["blacksmith", "depot: provider_unhealthy"]);
	expect(route("depot", "blacksmith")).toEqual([
		"depot",
		"blacksmith: provider_unhealthy",
	]);
});

it("asks for a machine big enough for the job, whatever the priority", () => {
	const settings = (["depot", "blacksmith"] as const).reduce(
		(current, key, priority) =>
			updateProviderSettings(
				current,
				JSON.stringify({
					integration: {
						...buildRunnerIntegration(key, {
							runsOn: [
								key === "depot"
									? "depot-ubuntu-24.04"
									: "blacksmith-8vcpu-ubuntu-2404",
							],
						}),
						enabled: true,
					},
					routing: {
						repositoryIds: [11],
						priority: priority + 1,
						publicRepositories: false,
					},
				}),
			),
		parseProviderSettings(),
	);
	const route = (query: string) =>
		selectProvider(
			settings,
			{
				id: 10,
				repository: { id: 11, private: true, owner: { type: "Organization" } },
			},
			"org/repo",
			new URLSearchParams(query),
		)?.provider;
	expect(route("")).toBe("depot");
	expect(route("vcpus=8")).toBe("blacksmith");
	expect(route("vcpus=16")).toBeUndefined();
	expect(route("vcpus=lots")).toBeUndefined();
});

it("offers a provider's next label when the first one is refused", () => {
	const [first, second] = labelChoices("starsling");
	if (!first || !second) throw new Error("two labels needed");
	const settings = updateProviderSettings(
		parseProviderSettings(),
		JSON.stringify({
			integration: {
				...buildRunnerIntegration("starsling", { runsOn: [first, second] }),
				enabled: true,
			},
			routing: { repositoryIds: [11], priority: 1, publicRepositories: false },
		}),
	);
	const route = (...full: string[]) =>
		selectProvider(
			settings,
			{
				id: 10,
				repository: { id: 11, private: true, owner: { type: "Organization" } },
			},
			"org/repo",
			new URLSearchParams(),
			[],
			(_provider, label) =>
				full.includes(label)
					? { reason: "offer_full", detail: "1 of 1 in use" }
					: undefined,
		)?.runner;
	expect(route()).toBe(first);
	expect(route(first)).toBe(second);
	expect(route(first, second)).toBeUndefined();
});
