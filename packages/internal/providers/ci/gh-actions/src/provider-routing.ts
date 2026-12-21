import type { Configuration } from "@hobo/ci-core";
import { z } from "zod";
import type { RouteIdentity } from "./oidc.js";
import type { OnboardingGithubPort } from "./onboarding.js";
import { extraPlatforms, providerAccess } from "./provider-access.js";
import { hostedRunnerAdapters } from "./provider-contracts.js";
import {
	type ProviderSettings,
	type ProviderSettingsStore,
	parseProviderSettings,
} from "./provider-settings.js";
export const RoutingRepository = z.object({
	id: z.number().int().positive(),
	private: z.boolean(),
	owner: z.object({ type: z.enum(["User", "Organization"]) }),
});
const Run = z.object({
	id: z.number().int().positive(),
	run_attempt: z.number().int().positive(),
	event: z.string(),
	status: z.literal("in_progress"),
	head_sha: z.string(),
	repository: RoutingRepository,
	head_repository: z.object({ id: z.number() }),
	actor: z.object({ login: z.string() }).optional(),
	triggering_actor: z.object({ login: z.string() }).optional(),
});
export function selectProvider(
	settings: ProviderSettings,
	run: Pick<
		z.infer<typeof Run>,
		"id" | "repository" | "actor" | "triggering_actor"
	>,
	repository: string,
	params: URLSearchParams,
) {
	const wanted = params.get("provider"),
		requested = params.get("label"),
		platform = params.get("platform") ?? "linux-x64";
	if (
		!["linux-x64", "linux-arm64", "windows-x64", "macos-arm64"].includes(
			platform,
		)
	)
		return undefined;
	const owner = repository.split("/")[0]?.toLowerCase();
	for (const policy of [...settings.routing].sort(
		(a, b) => a.priority - b.priority || a.id.localeCompare(b.id),
	)) {
		const entry = settings.integrations.find((item) => item.id === policy.id);
		if (
			!entry?.enabled ||
			!policy.repositoryIds.includes(run.repository.id) ||
			(entry.organization && entry.organization.toLowerCase() !== owner)
		)
			continue;
		const key = entry.provider;
		if (wanted && key !== wanted) continue;
		const [account, visibility] = providerAccess[key];
		if (
			account === "organization" &&
			run.repository.owner.type !== "Organization" &&
			!(key === "lizard" && policy.lizardPersonal)
		)
			continue;
		if (!run.repository.private) {
			if (!policy.publicRepositories || visibility === "private") continue;
			if (key === "boat" && policy.boatUsers.length) {
				const allowed = new Set(
					policy.boatUsers.map((user) => user.toLowerCase()),
				);
				if (
					![run.actor, run.triggering_actor].every(
						(user) => user && allowed.has(user.login.toLowerCase()),
					)
				)
					continue;
			}
		}
		const adapter = hostedRunnerAdapters.get(key);
		if (!adapter) continue;
		const labels =
			policy.primaryLabels && platform === `linux-${adapter.architecture}`
				? entry.runsOn
				: [];
		const extras = policy.additionalLabels.filter((label) =>
			extraPlatforms(key)[platform]?.includes(label),
		);
		if (key === "tuist" && policy.tuistProfile?.platform === platform)
			extras.push(policy.tuistProfile.label);
		const label = [...labels, ...extras].find(
			(value) => !requested || requested === value,
		);
		if (!label) continue;
		return {
			provider: key,
			runner: extras.includes(label) ? label : adapter.hostLabel(label, run.id),
			platform,
		};
	}
	return undefined;
}

export async function routeProvider(
	request: Request,
	identity: RouteIdentity,
	github: OnboardingGithubPort,
	store: ProviderSettingsStore | undefined,
	configuration: () => Promise<Configuration | undefined>,
) {
	const fail = (status: number, error: string) =>
		Response.json({ error }, { status });
	if (request.method !== "POST") return fail(405, "POST required");
	if (!store) return fail(503, "provider storage unavailable");
	const token = /^Bearer (\S{1,16000})$/.exec(
		request.headers.get("authorization") ?? "",
	)?.[1];
	const claims = token
		? await identity.verify(token).catch(() => undefined)
		: undefined;
	if (!claims) return fail(401, "workflow identity required");
	const config = await configuration();
	const connections = config?.connections.filter(
		(c) =>
			String(c.repositoryId) === claims.repository_id &&
			c.repository.toLowerCase() === claims.repository.toLowerCase(),
	);
	const connection = connections?.[0];
	if (
		!connection ||
		connections?.length !== 1 ||
		!config?.accounts.some((a) => a.id === connection.accountId)
	)
		return fail(403, "repository not connected");
	const response = await github.request(
		connection.installationId,
		`/repos/${connection.repository}/actions/runs/${claims.run_id}`,
	);
	if (!response.ok) {
		await response.body?.cancel();
		return fail(502, "GitHub run unavailable");
	}
	const parsed = Run.safeParse(await response.json());
	if (!parsed.success) return fail(403, "active repository workflow required");
	const run = parsed.data;
	if (
		String(run.id) !== claims.run_id ||
		String(run.run_attempt) !== claims.run_attempt ||
		run.event !== claims.event_name ||
		(run.event !== "pull_request" && run.head_sha !== claims.sha) ||
		run.repository.id !== connection.repositoryId ||
		run.head_repository.id !== connection.repositoryId
	)
		return fail(403, "workflow mismatch or fork");
	const settings = parseProviderSettings(
		(await store.read(connection.accountId))?.body,
	);
	const result = selectProvider(
		settings,
		run,
		connection.repository,
		new URL(request.url).searchParams,
	);
	return result
		? Response.json(result)
		: fail(409, "no eligible configured provider");
}
