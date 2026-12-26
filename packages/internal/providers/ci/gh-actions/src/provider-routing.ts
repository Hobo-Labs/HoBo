import { randomUUID } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import {
	type Configuration,
	evaluateRunnerAccess,
	type MachineRequirement,
	machineForJob,
	machineVerdict,
	RunnerRouteDecisionSchema,
	RunnerRouteEventSchema,
	RunnerRouteRequestSchema,
	type RunnerRouteSkip,
	RunnerRouteSkipSchema,
} from "@hobo/ci-core";
import type { RunnerSkipReason } from "@hobo/ci-core/runner-order";
import {
	githubMachineTypes,
	runnerAccessPolicies,
} from "@hobo/ci-runner-catalog/runner-order";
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
import { GithubCiFile } from "./relay-answer/ci-file.js";
import { type RouteRecorder, recordRoute } from "./route-recorder.js";
import { parseCiRunnerOrder, WorkflowPath } from "./runner-order-config.js";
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
	path: z.string().optional(),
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
	> &
		Partial<Pick<z.infer<typeof Run>, "event" | "run_attempt">>,
	repository: string,
	params: URLSearchParams,
	passedOver: RunnerRouteSkip[] = [],
	context: { nowMs: number; machine?: MachineRequirement | undefined } = {
		nowMs: Date.now(),
	},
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
		const candidates = [...labels, ...extras].filter(
			(value) => !requested || requested === value,
		);
		if (!candidates.length) {
			pass(
				"not_provider_label",
				requested
					? `it has no runner with the requested label for ${platform}`
					: `it has no runner for ${platform}`,
			);
			continue;
		}
		const label = candidates.find((value) => {
			if (context.machine) {
				const verdict = machineVerdict(
					context.machine,
					{ repository, provider: key, label: value },
					githubMachineTypes(key, run.repository.private, String(run.id)),
				);
				if (verdict !== "fit") {
					pass(
						verdict === "unknown" ? "machine_unknown" : "machine_mismatch",
						value,
					);
					return false;
				}
			}
			if (key !== "jog" && !policy.repositoryAccess) return true;
			const verdict = evaluateRunnerAccess(
				runnerAccessPolicies[key],
				{
					repository,
					provider: key,
					label: value,
					event: run.event ?? "",
					fork: false,
					visibility: run.repository.private ? "private" : "public",
					runId: String(run.id),
					attempt: run.run_attempt,
				},
				{
					nowMs: context.nowMs,
					ownerType:
						run.repository.owner.type === "User" ? "user" : "organization",
					observations: policy.repositoryAccess ?? [],
				},
			);
			if (!verdict.allowed) pass("provider_access", verdict.detail);
			return verdict.allowed;
		});
		if (!label) continue;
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
	const job = searchParams.get("job");
	let machine: MachineRequirement | undefined;
	if (job !== null) {
		if (
			!job.trim() ||
			job.length > 200 ||
			searchParams.getAll("job").length !== 1
		)
			return fail(400, "one job name required");
		const path = WorkflowPath.safeParse(run.path);
		if (!path.success) return fail(403, "workflow path unavailable");
		try {
			const document = await new GithubCiFile(
				github,
				connection.installationId,
			).read(connection.repository, run.head_sha);
			if (document === undefined) return fail(409, "machine manifest missing");
			const parsedOrder = parseCiRunnerOrder(document, path.data, job);
			if (parsedOrder.source !== "committed")
				return fail(409, "invalid or missing machine manifest");
			machine = machineForJob(parsedOrder.order, job);
			if (!machine) return fail(409, "no machine for this job");
		} catch {
			return fail(502, "machine manifest unavailable");
		}
	}
	const result = selectProvider(
		settings,
		run,
		connection.repository,
		searchParams,
		passedOver,
		{ nowMs: (recorder?.nowMs ?? Date.now)(), machine },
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
				job: job ?? askedFor(searchParams),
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
