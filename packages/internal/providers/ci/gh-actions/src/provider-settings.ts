import { type Connection, RunnerAccessObservationsSchema } from "@hobo/ci-core";
import { z } from "zod";
import { ControlError } from "./account-operations.js";
import type { OnboardingGithubPort } from "./onboarding.js";
import { extraPlatforms, providerAccess } from "./provider-access.js";
import {
	findRawSecrets,
	RUNNER_INTEGRATION_PROVIDERS,
	RUNNER_PROVIDER_PROFILES,
	RunnerIntegrationSchema,
	RunnerIntegrationsSchema,
} from "./runner-integrations.js";

export const PROVIDER_SETTINGS_PATH = "/ci/accounts/self/runner-integrations";
const Provider = z.enum(RUNNER_INTEGRATION_PROVIDERS);
const Routing = z
	.object({
		repositoryIds: z.array(z.number().int().positive()).min(1).max(1000),
		priority: z.number().int().min(1).max(999),
		publicRepositories: z.boolean(),
		repositoryAccess: RunnerAccessObservationsSchema.optional(),
		lizardPersonal: z.boolean().default(false),
		primaryLabels: z.boolean().default(true),
		boatUsers: z
			.array(z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}$/))
			.max(100)
			.default([]),
		tuistProfile: z
			.object({
				label: z
					.string()
					.regex(/^tuist-(?!linux$|macos$)[a-z0-9][a-z0-9-]{0,56}$/),
				platform: z.enum(["linux-x64", "macos-arm64"]),
			})
			.strict()
			.optional(),
		additionalLabels: z.array(z.string().max(64)).max(100).default([]),
	})
	.strict();
const Settings = z
	.object({
		integrations: RunnerIntegrationsSchema,
		routing: z
			.array(Routing.extend({ id: z.string() }))
			.max(100)
			.default([]),
		disconnected: z.array(Provider).max(RUNNER_INTEGRATION_PROVIDERS.length),
	})
	.strict();
export type ProviderSettings = z.infer<typeof Settings>;
export type ProviderSettingsStore = {
	read(
		accountId: string,
	): Promise<{ body: string; version: string } | undefined>;
	write(
		accountId: string,
		body: string,
		version: string | undefined,
	): Promise<boolean>;
};
const Change = z.union([
	z
		.object({
			integration: RunnerIntegrationSchema,
			routing: Routing.nullable().optional(),
		})
		.strict(),
	z.object({ disconnect: Provider }).strict(),
]);

export function parseProviderSettings(body?: string): ProviderSettings {
	return body === undefined
		? { integrations: [], disconnected: [], routing: [] }
		: Settings.parse(JSON.parse(body));
}

export function updateProviderSettings(
	current: ProviderSettings,
	body: string,
): ProviderSettings {
	const change = Change.safeParse(JSON.parse(body));
	if (!change.success || findRawSecrets(change.data).length)
		throw new ControlError(400, "invalid integration or credential");
	const input = change.data;
	if ("disconnect" in input)
		return {
			routing: current.routing.filter((policy) =>
				current.integrations.some(
					(item) => item.id === policy.id && item.provider !== input.disconnect,
				),
			),
			integrations: current.integrations.filter(
				(entry) => entry.provider !== input.disconnect,
			),
			disconnected: [...new Set([...current.disconnected, input.disconnect])],
		};
	const entry = input.integration;
	const previous = current.integrations.find((item) => item.id === entry.id);
	if (previous && previous.provider !== entry.provider)
		throw new ControlError(409, "integration id belongs to another provider");
	const routing = current.routing.filter((policy) => policy.id !== entry.id);
	if (input.routing) {
		const policy = input.routing;
		if (
			(policy.publicRepositories &&
				providerAccess[entry.provider][1] === "private") ||
			policy.repositoryAccess?.some((row) => row.provider !== entry.provider) ||
			(policy.boatUsers.length && entry.provider !== "boat") ||
			(policy.lizardPersonal && entry.provider !== "lizard") ||
			(policy.tuistProfile && entry.provider !== "tuist") ||
			(!policy.primaryLabels &&
				!policy.additionalLabels.length &&
				!policy.tuistProfile) ||
			policy.additionalLabels.some(
				(label) =>
					!Object.values(extraPlatforms(entry.provider)).flat().includes(label),
			)
		)
			throw new ControlError(400, "unsupported provider settings");
		routing.push({ ...policy, id: entry.id });
	} else if (input.routing === undefined) {
		const existing = current.routing.find((policy) => policy.id === entry.id);
		if (existing) {
			if (
				!previous ||
				previous.organization !== entry.organization ||
				JSON.stringify(previous.runsOn) !== JSON.stringify(entry.runsOn)
			)
				throw new ControlError(409, "edit direct routing on the provider page");
			routing.push(existing);
		}
	}
	const next = Settings.safeParse({
		routing,
		integrations: [
			...current.integrations.filter((item) => item.id !== entry.id),
			entry,
		],
		disconnected: current.disconnected.filter((key) => key !== entry.provider),
	});
	if (!next.success) throw new ControlError(400, "invalid integrations");
	return next.data;
}

const GithubRunners = z.object({
	runners: z
		.array(
			z.object({
				status: z.string(),
				labels: z.array(z.object({ name: z.string() })),
			}),
		)
		.max(100),
});

export async function observedRunnerLabels(
	github: OnboardingGithubPort,
	connection: Connection,
	provider: string | null,
) {
	const key = Provider.safeParse(provider);
	if (!key.success) throw new ControlError(400, "unknown runner provider");
	const profile = RUNNER_PROVIDER_PROFILES[key.data];
	const result = await github.request(
		connection.installationId,
		`/repos/${connection.repository}/actions/runners?per_page=100`,
	);
	if (!result.ok) {
		await result.body?.cancel();
		throw new ControlError(502, "GitHub runner listing unavailable");
	}
	const { runners } = GithubRunners.parse(await result.json());
	const online = new Set<string>();
	for (const runner of runners) {
		if (runner.status !== "online") continue;
		for (const item of runner.labels) {
			const name = item.name.toLowerCase();
			const label =
				key.data === "runs-on"
					? name.replace(/^runs-on=\d+\/runner=/, "runs-on-")
					: name;
			if (profile.labelPattern.test(label) && !findRawSecrets(label).length)
				online.add(label);
		}
	}
	return { online: [...online], sampled: runners.length };
}
