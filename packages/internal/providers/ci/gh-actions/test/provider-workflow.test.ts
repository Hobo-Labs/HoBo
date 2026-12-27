import { runInNewContext } from "node:vm";
import type { RunnerRouteSkip } from "@hobo/ci-core";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";
import { compileHostedWorkflow } from "../src/hosted-workflow.js";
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
it("materializes only HoBo jobs and binds native pins and machine needs before queueing", () => {
	const source = `
on: [push]
jobs:
  lint:
    runs-on: ubuntu-latest
    steps: [{run: lint}]
  build:
    needs: lint
    runs-on: hobo
    steps: [{run: build}]
  check:
    runs-on: hobo@blacksmith
    hobo:
      label: blacksmith-8vcpu-ubuntu-2404
      machine: {vcpus: 8}
    steps: [{run: check}]
  smoke:
    runs-on: hobo@custom/lab
    steps: [{run: test}]
`;
	const origin = "https://relay.example";
	const { jobs } = parse(
		compileHostedWorkflow(source, origin, {
			requirements: {
				labels: { vcpus: "2", memoryGb: "7", os: "linux", arch: "x64" },
			},
		}),
	);
	expect(jobs.lint).toEqual(parse(source).jobs.lint);
	expect(jobs.build.needs).toEqual(["lint", "hobo_build"]);
	expect(jobs.build["runs-on"]).toBe("${{ needs.hobo_build.outputs.runner }}");
	expect(jobs.hobo_build.permissions).toEqual({ "id-token": "write" });
	expect(jobs.hobo_build.steps[0].env).toMatchObject({
		HOBO_PROVIDER: "",
		HOBO_VCPUS: "2",
		HOBO_MEMORY_GB: "7",
		PLATFORM: "linux-x64",
		HOBO_UNKNOWN: "skip",
	});
	expect(jobs.hobo_check.steps[0].env).toMatchObject({
		HOBO_PROVIDER: "blacksmith",
		HOBO_LABEL: "blacksmith-8vcpu-ubuntu-2404",
		HOBO_VCPUS: "8",
		HOBO_MEMORY_GB: "",
	});
	expect(jobs.check).not.toHaveProperty("hobo");
	expect(jobs.hobo_smoke.steps[0].env.HOBO_INTEGRATION).toBe("lab");
	expect(() =>
		compileHostedWorkflow(
			source.replace("hobo@blacksmith", "hobo@bogus"),
			origin,
		),
	).toThrow();
	expect(() =>
		compileHostedWorkflow(source, origin, {
			requirements: { labels: { gpu: "1" } },
		}),
	).toThrow();
	expect(() =>
		compileHostedWorkflow(source.replace("lint:", "hobo_build:"), origin),
	).toThrow();
});
it("allows a discovery request only on an authorized matching integration", () => {
	const settings = updateProviderSettings(
		parseProviderSettings(),
		JSON.stringify({
			integration: {
				...buildRunnerIntegration("namespace", {
					runsOn: ["namespace-profile-lab"],
				}),
				enabled: true,
				id: "lab",
			},
			routing: { repositoryIds: [11], priority: 1, publicRepositories: false },
		}),
	);
	const route = (integration: string, unknown: string, privateRepo = true) =>
		selectProvider(
			settings,
			{
				id: 10,
				repository: {
					id: 11,
					private: privateRepo,
					owner: { type: "Organization" },
				},
			},
			"owner/repo",
			new URLSearchParams({ integration, unknown, vcpus: "3" }),
		);
	expect(route("lab", "skip")).toBeUndefined();
	expect(route("dev", "probe")).toBeUndefined();
	expect(route("lab", "probe", false)).toBeUndefined();
	expect(route("lab", "probe")).toMatchObject({
		runner: "namespace-profile-lab",
		probe: true,
	});
});
it("refuses stale routing replies and measures capacity before executing a discovery payload", async () => {
	const { jobs } = parse(
		compileHostedWorkflow(
			"jobs:\n  test:\n    runs-on: hobo\n    steps: [{run: tests}]",
			"https://relay.example",
			{ vcpus: 2, memoryGb: 7, unknown: "probe" },
		),
	);
	const step = jobs.hobo_test.steps[0];
	const output: Record<string, string> = {};
	const core = {
		getIDToken: async () => "workflow",
		setOutput: (key: string, value: string) => {
			output[key] = value;
		},
		setFailed: (message: string) => {
			throw new Error(message);
		},
		info: () => undefined,
	};
	const run = (reply: { runner: string; probe?: boolean }) =>
		runInNewContext(`(async()=>{${z.string().parse(step.with.script)}})()`, {
			process: { env: step.env },
			URL,
			AbortSignal,
			core,
			fetch: async (url: URL) => {
				expect(url.searchParams.get("unknown")).toBe("probe");
				expect(url.searchParams.get("memory-gb")).toBe("7");
				return Response.json(reply);
			},
		});
	await expect(run({ runner: "jog" })).rejects.toThrow("acknowledged");
	expect(output).toEqual({});
	await run({ runner: "namespace-profile-lab", probe: true });
	expect(output).toEqual({ probe: "true", runner: "namespace-profile-lab" });
	const measure = jobs.test.steps[0];
	const check = (cpu: number, gb: number) =>
		runInNewContext(z.string().parse(measure.with.script), {
			require: () => ({
				platform: () => "linux",
				arch: () => "x64",
				availableParallelism: () => cpu,
				totalmem: () => gb * 1e9,
			}),
			process: { env: measure.env },
			core,
		});
	expect(() => check(1, 8)).toThrow("assigned machine");
	expect(() => check(2, 6)).toThrow("assigned machine");
	check(2, 7);
});

it("enforces the same finite CPU and RAM limits for Jog aliases and explicit sizes on a public repository", () => {
	const run = {
		id: 20,
		repository: { id: 11, private: false, owner: { type: "User" as const } },
	};
	for (const prefix of ["jog", "jog-max"]) {
		for (const cpu of [2, 4, 8, 16, 32]) {
			const sized = `${prefix}-${cpu}vcpu`;
			for (const label of cpu === 2 ? [prefix, sized] : [sized]) {
				const settings = updateProviderSettings(
					parseProviderSettings(),
					JSON.stringify({
						integration: {
							...buildRunnerIntegration("jog", { runsOn: [label] }),
							enabled: true,
						},
						routing: {
							repositoryIds: [11],
							priority: 1,
							publicRepositories: true,
						},
					}),
				);
				const route = (vcpus: number, memory: number) =>
					selectProvider(
						settings,
						run,
						"owner/repo",
						new URLSearchParams({
							vcpus: String(vcpus),
							"memory-gb": String(memory),
						}),
					);
				expect(route(cpu, 4 * cpu)?.runner, label).toBe(label);
				expect(route(cpu + 1, 4 * cpu), label).toBeUndefined();
				expect(route(cpu, 4 * cpu + 1), label).toBeUndefined();
			}
		}
	}
});
