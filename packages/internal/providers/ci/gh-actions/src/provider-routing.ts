import { randomUUID } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import {
	type Configuration,
	machineShortfall,
	type RunnerMachineNeeds,
	RunnerRouteDecisionSchema,
	RunnerRouteEventSchema,
	RunnerRouteRequestSchema,
	type RunnerRouteSkip,
	RunnerRouteSkipSchema,
} from "@hobo/ci-core";
import type { RunnerSkipReason } from "@hobo/ci-core/runner-order";
import { z } from "zod";
import { labelMachine } from "./isolated-worker/job-machine.js";
import { enabledLabelOffer } from "./label-offer.js";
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
		params.get("integration"),
		params.get("unknown"),
	].filter((value) => value);
	return `runner route (${asked.join(", ").slice(0, 200)})`;
}

export type ProviderRefusal = Readonly<{
	reason: Extract<
		RunnerSkipReason,
		"provider_unhealthy" | "offer_full" | "budget_limit"
	>;
	detail: string;
}>;
export type ProviderStanding = (
	provider: string,
	label: string,
) => ProviderRefusal | undefined;

export interface ProviderStandingPort {
	standing(accountId: string): Promise<ProviderStanding>;
	chosen(accountId: string, provider: string, label: string): Promise<void>;
}

const MACHINE_PARAMS = { vcpus: "vcpus", memoryGb: "memory-gb" } as const;

function machineNeeds(params: URLSearchParams): RunnerMachineNeeds | undefined {
	const read = (name: string) => {
		const text = params.get(name);
		return text === null || text === ""
			? undefined
			: (z.coerce.number().positive().max(4096).safeParse(text).data ??
					Number.NaN);
	};
	const needs = {
		vcpus: read(MACHINE_PARAMS.vcpus),
		memoryGb: read(MACHINE_PARAMS.memoryGb),
	};
	return Number.isNaN(needs.vcpus) || Number.isNaN(needs.memoryGb)
		? undefined
		: needs;
}

export const UNKNOWN_SPEND: ProviderRefusal = {
	reason: "budget_limit",
	detail: "the spend already held is not known yet",
};

function unknownSpend(configuration: Configuration, accountId: string) {
	const offers = configuration.accounts
		.filter(({ id }) => id === accountId)
		.flatMap((account) => account.offers);
	return (provider: string, label: string): ProviderRefusal | undefined =>
		enabledLabelOffer(offers, provider, label) ? UNKNOWN_SPEND : undefined;
}

function chooseProvider(
	settings: ProviderSettings,
	run: Pick<
		z.infer<typeof Run>,
		"id" | "repository" | "actor" | "triggering_actor"
	>,
	repository: string,
	params: URLSearchParams,
	passedOver: RunnerRouteSkip[] = [],
	standing: ProviderStanding = () => undefined,
) {
	const discovery = params.get("unknown");
	const integration = params.get("integration");
	if (discovery !== null && discovery !== "skip" && discovery !== "probe")
		return undefined;
	if (integration === "") return undefined;
	const needs = machineNeeds(params);
	if (!needs) return undefined;
	const wanted = params.get("provider"),
		requested = params.get("label"),
		platform = params.get("platform") ?? DEFAULT_PLATFORM;
	if (!PLATFORMS.has(platform)) return undefined;
	const owner = repository.split("/")[0]?.toLowerCase();
	type Choice = Readonly<{
		provider: string;
		label: string;
		runner: string;
		platform: string;
	}>;
	let chosen: Choice | undefined;
	let probe: { choice: Choice; skip: RunnerRouteSkip } | undefined;
	let lastResort: { choice: Choice; skip: RunnerRouteSkip } | undefined;
	for (const policy of [...settings.routing].sort(
		(a, b) => a.priority - b.priority || a.id.localeCompare(b.id),
	)) {
		const entry = settings.integrations.find((item) => item.id === policy.id);
		if (!entry) continue;
		const key = entry.provider;
		const pass = (reason: RunnerSkipReason, detail: string) => {
			const skip = create(RunnerRouteSkipSchema, { key, reason, detail });
			passedOver.push(skip);
			return skip;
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
		if (
			(wanted && key !== wanted) ||
			(integration && integration !== entry.id)
		) {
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
		const offered = [...labels, ...extras].filter(
			(value) => !requested || requested === value,
		);
		const choiceOf = (label: string): Choice => ({
			provider: key,
			label,
			runner: extras.includes(label) ? label : adapter.hostLabel(label, run.id),
			platform,
		});
		const fitting: string[] = [];
		const unknown: string[] = [];
		let reason: string | undefined;
		for (const value of offered) {
			const capacity = labelMachine(key, value, !run.repository.private);
			const shortage = capacity && machineShortfall(needs, capacity);
			if (shortage) {
				reason ??= shortage;
				continue;
			}
			if (
				discovery !== null &&
				((needs.vcpus !== undefined && !Number.isFinite(capacity?.vcpus)) ||
					(needs.memoryGb !== undefined &&
						!Number.isFinite(capacity?.memoryGb)))
			)
				unknown.push(value);
			else fitting.push(value);
		}
		const considerProbe = (skip: RunnerRouteSkip) => {
			if (chosen || probe || discovery !== "probe") return;
			const label = unknown.find((value) => !standing(key, value));
			if (label) probe = { choice: choiceOf(label), skip };
		};
		if (!fitting.length && offered.length) {
			considerProbe(
				pass(
					"no_size",
					unknown.length
						? "the declared capacity needs measurement"
						: (reason ?? "its machines are too small"),
				),
			);
			continue;
		}
		if (!fitting.length) {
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
		const refused = fitting.flatMap((label) => {
			const refusal = standing(key, label);
			return refusal ? [{ label, ...refusal }] : [];
		});
		const open = fitting.find((label) =>
			refused.every((refusal) => refusal.label !== label),
		);
		if (open === undefined) {
			const unhealthy = refused.find(
				({ reason }) => reason === "provider_unhealthy",
			);
			const refusal = unhealthy ?? refused[0];
			if (!refusal) continue;
			const skip = pass(refusal.reason, refusal.detail);
			considerProbe(skip);
			if (unhealthy) lastResort ??= { choice: choiceOf(unhealthy.label), skip };
			continue;
		}
		chosen = choiceOf(open);
	}
	if (discovery !== null) {
		if (chosen) return { ...chosen, probe: false };
		if (!probe) return undefined;
		passedOver.splice(passedOver.indexOf(probe.skip), 1);
		return { ...probe.choice, probe: true };
	}
	if (chosen || !lastResort) return chosen;
	passedOver.splice(passedOver.indexOf(lastResort.skip), 1);
	return lastResort.choice;
}

function routeOf(chosen: ReturnType<typeof chooseProvider>) {
	if (!chosen) return undefined;
	const { provider, runner, platform } = chosen;
	const result = { provider, runner, platform };
	return "probe" in chosen ? { ...result, probe: chosen.probe } : result;
}

export function selectProvider(...asked: Parameters<typeof chooseProvider>) {
	return routeOf(chooseProvider(...asked));
}

export async function routeProvider(
	request: Request,
	identity: RouteIdentity,
	github: OnboardingGithubPort,
	store: ProviderSettingsStore | undefined,
	configuration: () => Promise<Configuration | undefined>,
	recorder?: RouteRecorder,
	port?: ProviderStandingPort,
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
	if (!machineNeeds(searchParams))
		return fail(400, "vcpus and memory-gb must be positive numbers");
	const standing = await port
		?.standing(connection.accountId)
		.catch(() => unknownSpend(config, connection.accountId));
	const chosen = chooseProvider(
		settings,
		run,
		connection.repository,
		searchParams,
		passedOver,
		standing,
	);
	const result = routeOf(chosen);
	if (chosen)
		await port
			?.chosen(connection.accountId, chosen.provider, chosen.label)
			.catch(() => undefined);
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
