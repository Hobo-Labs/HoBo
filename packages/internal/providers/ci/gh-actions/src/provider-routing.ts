import { randomUUID } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import {
	type Configuration,
	RunnerRouteDecisionSchema,
	RunnerRouteEventSchema,
	RunnerRouteRequestSchema,
	type RunnerRouteSkip,
	RunnerRouteSkipSchema,
} from "@hobo/ci-core";
import type { RunnerSkipReason } from "@hobo/ci-core/runner-order";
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
import { type RouteRecorder, recordRoute } from "./route-recorder.js";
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
const NO_PROVIDER = "no eligible configured provider";
const DEFAULT_PLATFORM = "linux-x64";
const PLATFORMS = new Set([
	DEFAULT_PLATFORM,
	"linux-arm64",
	"windows-x64",
	"macos-arm64",
]);

function askedFor(params: URLSearchParams): string {
	const asked = [
		params.get("platform") ?? DEFAULT_PLATFORM,
		params.get("provider"),
		params.get("label"),
	].filter((value) => value);
	return `runner route (${asked.join(", ").slice(0, 200)})`;
}

export function selectProvider(
	settings: ProviderSettings,
	run: Pick<
		z.infer<typeof Run>,
		"id" | "repository" | "actor" | "triggering_actor"
	>,
	repository: string,
	params: URLSearchParams,
	passedOver: RunnerRouteSkip[] = [],
) {
	const wanted = params.get("provider"),
		requested = params.get("label"),
		platform = params.get("platform") ?? DEFAULT_PLATFORM;
	if (!PLATFORMS.has(platform)) return undefined;
	const owner = repository.split("/")[0]?.toLowerCase();
	let chosen:
		| Readonly<{ provider: string; runner: string; platform: string }>
		| undefined;
	for (const policy of [...settings.routing].sort(
		(a, b) => a.priority - b.priority || a.id.localeCompare(b.id),
	)) {
		const entry = settings.integrations.find((item) => item.id === policy.id);
		if (!entry) continue;
		const key = entry.provider;
		const pass = (reason: RunnerSkipReason, detail: string) => {
			passedOver.push(create(RunnerRouteSkipSchema, { key, reason, detail }));
		};
		if (!entry.enabled) {
			pass("not_configured", "it is turned off");
			continue;
		}
		if (!policy.repositoryIds.includes(run.repository.id)) {
			pass("not_configured", "it is not set up for this repository");
			continue;
		}
		if (entry.organization && entry.organization.toLowerCase() !== owner) {
			pass("not_configured", "it is set up for another organization");
			continue;
		}
		if (wanted && key !== wanted) {
			pass("not_provider_label", "the workflow asked for another provider");
			continue;
		}
		const [account, visibility] = providerAccess[key];
		if (
			account === "organization" &&
			run.repository.owner.type !== "Organization" &&
			!(key === "lizard" && policy.lizardPersonal)
		) {
			pass("not_configured", "it serves organizations only");
			continue;
		}
		if (!run.repository.private) {
			if (!policy.publicRepositories || visibility === "private") {
				pass("public_repository", "it is not open to public repositories");
				continue;
			}
			if (key === "boat" && policy.boatUsers.length) {
				const allowed = new Set(
					policy.boatUsers.map((user) => user.toLowerCase()),
				);
				if (
					![run.actor, run.triggering_actor].every(
						(user) => user && allowed.has(user.login.toLowerCase()),
					)
				) {
					pass("public_repository", "this user may not use it");
					continue;
				}
			}
		}
		const adapter = hostedRunnerAdapters.get(key);
		if (!adapter) {
			pass("offer_unusable", "no such provider here");
			continue;
		}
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
		if (!label) {
			pass(
				"not_provider_label",
				requested
					? `it has no runner with the requested label for ${platform}`
					: `it has no runner for ${platform}`,
			);
			continue;
		}
		if (chosen) {
			pass("ranked_lower", `${chosen.provider} comes first in the priority`);
			continue;
		}
		chosen = {
			provider: key,
			runner: extras.includes(label) ? label : adapter.hostLabel(label, run.id),
			platform,
		};
	}
	return chosen;
}

export async function routeProvider(
	request: Request,
	identity: RouteIdentity,
	github: OnboardingGithubPort,
	store: ProviderSettingsStore | undefined,
	configuration: () => Promise<Configuration | undefined>,
	recorder?: RouteRecorder,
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
	const { searchParams } = new URL(request.url);
	const passedOver: RunnerRouteSkip[] = [];
	const result = selectProvider(
		settings,
		run,
		connection.repository,
		searchParams,
		passedOver,
	);
	await recordRoute(recorder, "provider", ({ node, nowMs = Date.now }) =>
		create(RunnerRouteEventSchema, {
			type: "runner.route.Decided",
			accountId: connection.accountId,
			atMs: nowMs(),
			request: create(RunnerRouteRequestSchema, {
				repository: connection.repository,
				private: run.repository.private,
				event: run.event,
				runId: BigInt(run.id),
				runAttempt: run.run_attempt,
				job: askedFor(searchParams),
			}),
			decision: create(RunnerRouteDecisionSchema, {
				...(result
					? {
							outcome: "routed",
							runner: result.runner,
							step: result.provider,
						}
					: {
							outcome: "none",
							reason: PLATFORMS.has(
								searchParams.get("platform") ?? DEFAULT_PLATFORM,
							)
								? NO_PROVIDER
								: "the workflow asked for a platform the relay does not route",
						}),
				skipped: passedOver,
			}),
			mode: "provider",
			node,
			jobId: `provider-${randomUUID()}`,
		}),
	);
	return result ? Response.json(result) : fail(409, NO_PROVIDER);
}
