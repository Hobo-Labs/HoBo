import { createHash } from "node:crypto";
import {
	CampManagement,
	type CampTopology,
	type CdContext,
	type CredentialResolver,
	type SetRecord,
} from "@hobo/cd-core";
import type { ComposedContinuousDelivery } from "@hobo/cd-core/compose";
import {
	asCamp,
	CANARY_TRIAL_COOLDOWN_MS,
	CANARY_TRIAL_PERCENT,
	type CanaryMeasurement,
	type CanaryTrialGrant,
	type CanaryTrialGrantRequest,
	type CanaryTrialOptions,
	type CanaryTrialRoute,
	type CanaryTrialSubject,
	createDeliveryAdvisor,
	readCanaryTrials,
} from "@hobo/cd-core/rollout";
import type { DeliveryProposal } from "@hobo/cd-core/service";
import { createReleaseMonitor } from "@hobo/cd-core/telemetry";
import { readPrometheusMinute } from "@hobo/cd-source-adapters";
import type { HttpTransport } from "@hobo/core";
import {
	type AgentApproval,
	agentProposalDigest,
	agentTaskDigest,
	checkAgentApproval,
	checkAgentAuthority,
} from "@hobo/runtime-core";
import {
	checkCdCanaryTrial,
	type ParsedCdCanaryTrial,
} from "./_generated/cue/hobo/parse.js";
import type { YardRoute } from "./cd-yard-routes.js";
import { yardServing } from "./cd-yard-traffic.js";
import { signalBackend } from "./signal-monitor.js";

const MINUTE_MS = 60_000;
const COVERAGE = 5;
const SETTLE_MS = 2_000;
const RETRY_MS = 10_000;
const POLL_MS = 5_000;
const GRANT_MS = 3_600_000;
const MIN_WINDOW_MS = 10_000;
const MAX_WINDOW_MS = 30_000;
const CANARY_TRIAL_MIN_REQUESTS = 100;
const TOLERANCE = 4;
const AGENT = { kind: "agent", id: "canary-trial" } as const;
const ROLE = {
	role: "sre",
	version: "canary-trial/v1",
	profile: "operation",
	capabilities: ["reverse"],
} as const;
const REVERSAL = `restore-canary-${CANARY_TRIAL_PERCENT}`;

export type DeclaredCanaryTrial = ParsedCdCanaryTrial;

type Host = Readonly<{
	cd: ComposedContinuousDelivery;
	principal: string;
	route: YardRoute;
	http: HttpTransport;
	credentials: CredentialResolver;
}>;

type Cohort = Readonly<{ rate: number; requests: number }>;
type Minute = Readonly<{ baseline: Cohort; candidate: Cohort }>;

function window(heldMs: number): number {
	const usable = Math.floor((heldMs - MIN_WINDOW_MS) / 1000) * 1000;
	return Math.min(MAX_WINDOW_MS, Math.max(MIN_WINDOW_MS, usable));
}

function sha256(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

export function parseCanaryTrials(
	declared: readonly unknown[],
): readonly DeclaredCanaryTrial[] {
	const camps = new Set<string>();
	return declared.map((entry, index) => {
		const checked = checkCdCanaryTrial(entry);
		if (!checked.ok)
			throw new TypeError(`canaryTrials[${index}] is not a canary trial`);
		const { camp, operator, observer } = checked.value;
		if (new Set([AGENT.id, operator, observer.name]).size !== 3)
			throw new TypeError(
				`canaryTrials[${index}] needs an operator, an observer and an agent that differ`,
			);
		if (camps.has(camp))
			throw new TypeError(`canaryTrials[${index}] repeats a Camp`);
		camps.add(camp);
		return checked.value;
	});
}

export function canaryTrialRefusal(
	declared: readonly DeclaredCanaryTrial[],
	host: Readonly<{
		camps: readonly CampTopology[];
		routes: ReadonlyMap<string, YardRoute> | undefined;
		simulate: boolean;
		enrolled: boolean;
	}>,
): string | undefined {
	if (declared.length === 0) return undefined;
	if (host.enrolled) return "The release host cannot run canary trials.";
	if (host.simulate) return "A simulated host cannot run canary trials.";
	for (const { camp } of declared) {
		const target = host.camps.find(({ campId }) => campId === camp);
		if (!target) return `Canary trial Camp ${camp} is not declared.`;
		if (target.envType !== "staging")
			return `Canary trial Camp ${camp} is not a staging Camp.`;
		if (target.management !== CampManagement.MANAGED)
			return `Canary trial Camp ${camp} is not managed by this host.`;
		if (!host.routes?.get(camp)?.traffic)
			return `Canary trial Camp ${camp} has no Station traffic route.`;
	}
	return undefined;
}

function approvalOf(
	input: Readonly<{
		tenant: string;
		owner: string;
		campId: string;
		buildId: string;
		policy: string;
		scope: string;
		evidence: string;
		observer: string;
		capturedAt: number;
		expiresAt: number;
		reviewer: string;
		incident: string;
	}>,
): AgentApproval {
	const { tenant, campId, policy, scope, expiresAt } = input;
	const revision = input.buildId.replace(/^sha256:/u, "");
	const task: AgentApproval["task"] = {
		tenant,
		principal: AGENT.id,
		owner: input.owner,
		trigger: input.incident,
		role: ROLE.role,
		version: ROLE.version,
		target: campId,
		revision,
		policy,
		context: scope,
		deadline: expiresAt,
		maxAttempts: 1,
		maxTokens: 1,
	};
	const proposal: AgentApproval["proposal"] = {
		taskDigest: agentTaskDigest(task),
		action: "reverse",
		target: campId,
		revision,
		policy,
		evidenceDigest: input.evidence,
		expiresAt,
		intentDigest: scope,
		reversal: REVERSAL,
	};
	return {
		role: { ...ROLE, capabilities: [...ROLE.capabilities] },
		task,
		proposal,
		evidence: {
			tenant,
			target: campId,
			revision,
			digest: input.evidence,
			source: input.observer,
			capturedAt: input.capturedAt,
		},
		decision: {
			proposalDigest: agentProposalDigest(proposal),
			principal: input.reviewer,
			policy,
			decision: "approve",
			expiresAt,
		},
	};
}

export function canaryTrialOptions(
	declared: DeclaredCanaryTrial,
	host: Host,
): CanaryTrialOptions {
	const { cd, route, http, credentials } = host;
	const { scope } = cd;
	const { store, tenant } = scope.base;
	const { errors, observer, operator, mode, durationMs } = declared;
	const policyDigest = `sha256:${sha256(JSON.stringify(declared))}`;
	const minutes = new Map<string, Minute>();
	let asked: Readonly<{ key: string; atMs: number }> | undefined;
	let polled:
		| Readonly<{
				key: string;
				atMs: number;
				answer?: CanaryTrialGrant | "denied";
		  }>
		| undefined;

	const connect = (target: Parameters<typeof signalBackend>[0]) =>
		signalBackend(target, { http, credentials });

	async function builds({ predecessor, buildId }: CanaryTrialRoute) {
		const prior = await cd.desired.get(predecessor);
		return prior && { baseline: prior.buildId, candidate: buildId };
	}

	async function minutesOf(
		cohorts: NonNullable<Awaited<ReturnType<typeof builds>>>,
		now: number,
		exposedAtMs: number,
	) {
		const toMs = Math.floor(now / MINUTE_MS) * MINUTE_MS;
		if (toMs - COVERAGE * MINUTE_MS < exposedAtMs) return [];
		const wanted = Array.from({ length: COVERAGE }, (_, index) => {
			const atMs = toMs - (COVERAGE - 1 - index) * MINUTE_MS;
			return {
				atMs,
				key: `${cohorts.baseline}/${cohorts.candidate}/${atMs}`,
			};
		});
		for (const key of minutes.keys())
			if (!wanted.some((minute) => minute.key === key)) minutes.delete(key);
		const missing = wanted.filter(({ key }) => !minutes.has(key));
		const last = wanted.at(-1)?.key ?? "";
		if (
			missing.length > 0 &&
			now >= toMs + SETTLE_MS &&
			(asked?.key !== last || now >= asked.atMs + RETRY_MS)
		) {
			asked = { key: last, atMs: now };
			const backend = await connect(errors);
			const read = async (query: string, build: string, atMs: number) => {
				const sample = await readPrometheusMinute(backend, {
					query: query.replaceAll("$build", build),
					atMs,
				});
				return sample.ok ? sample.value : undefined;
			};
			const cohort = async (build: string, atMs: number) => {
				const [rate, requests] = await Promise.all([
					read(errors.rate, build, atMs),
					read(errors.requests, build, atMs),
				]);
				return rate === undefined || requests === undefined
					? undefined
					: { rate, requests: Math.round(requests) };
			};
			await Promise.all(
				missing.map(async ({ atMs, key }) => {
					const [baseline, candidate] = await Promise.all([
						cohort(cohorts.baseline, atMs),
						cohort(cohorts.candidate, atMs),
					]);
					if (baseline && candidate) minutes.set(key, { baseline, candidate });
				}),
			);
		}
		return wanted.flatMap(({ atMs, key }) => {
			const minute = minutes.get(key);
			return minute ? [{ atMs, ...minute }] : [];
		});
	}

	async function identities(subject: CanaryTrialSubject, target: SetRecord) {
		const { campId, promotionId } = subject;
		const [camp, prior, app] = await Promise.all([
			cd.topology.camp(campId),
			cd.desired.get(subject.predecessor),
			cd.build.get(subject.buildId),
		]);
		const service = app?.manifest?.bindle;
		if (!camp || !prior || !service) return undefined;
		const release = (set: SetRecord, promotion: string) => ({
			version: set.setId,
			revision: set.setId,
			digest: set.buildId,
			commit: set.resolvedSetDigest.replace(/^sha256:/u, ""),
			ciRun: set.gateDecisionId,
			promotionId: promotion,
		});
		return {
			tenant,
			project: camp.yardId,
			service,
			environment: "staging",
			deployment: {
				stationId: camp.stationId,
				yardId: camp.yardId,
				campId,
				provider: camp.provider,
				region: camp.regions[0] ?? "local",
				baseline: release(prior, prior.setId),
				candidate: release(target, promotionId),
			},
		};
	}

	async function advise(subject: CanaryTrialSubject, ctx: CdContext) {
		const { campId, current, predecessor } = subject;
		const hold = { action: "hold", reason: "unavailable" } as const;
		const [target, cohorts] = await Promise.all([
			cd.desired.current(campId),
			builds(subject),
		]);
		if (!target || target.setId !== current || !cohorts) return hold;
		const identity = await identities(subject, target);
		if (!identity) return hold;
		const monitor = createReleaseMonitor({
			...identity,
			layer: "application",
			metric: "errors",
		});
		for (const { atMs, ...minute } of await minutesOf(
			cohorts,
			ctx.now(),
			subject.exposedAtMs,
		))
			for (const cohort of ["baseline", "candidate"] as const)
				await monitor[cohort](
					{
						atMs,
						value: minute[cohort].rate,
						unit: "1",
						traffic: minute[cohort].requests,
						attributes: {},
					},
					{ tenant, now: () => atMs },
				);
		return createDeliveryAdvisor({
			tenant,
			environment: identity.environment,
			project: identity.project,
			service: identity.service,
			campId,
			current,
			predecessor,
			policyDigest,
			limit: errors.limit,
			minTraffic: errors.minRequests,
			desired: cd.desired,
			monitor,
			checks: async () => {
				const [promotion, serving, conflicts] = await Promise.all([
					cd.promotions.get(subject.promotionId),
					yardServing(scope, route, target, false),
					cd.posture.conflicts(campId),
				]);
				const admitted = promotion?.buildId === target.buildId;
				return {
					ci: admitted,
					provenance: admitted,
					budget: admitted,
					window: admitted,
					reversalTested: serving,
					dataCompatible: serving,
					capacity: serving,
					posture: conflicts.length === 0,
				};
			},
		})(ctx);
	}

	async function measure(
		input: Parameters<CanaryTrialOptions["measure"]>[0],
		ctx: CdContext,
	): Promise<CanaryMeasurement | undefined> {
		const atMs = Math.floor(ctx.now() / 1000) * 1000;
		const fromMs = Math.max(
			Math.ceil(input.sinceMs / 1000) * 1000,
			atMs -
				(input.percent === 0 ? window(atMs - input.sinceMs) : MAX_WINDOW_MS),
		);
		const cohorts = await builds(input.route);
		if (!cohorts || atMs - fromMs < MIN_WINDOW_MS) return undefined;
		const backend = await connect(observer);
		const count = async (build: string) => {
			const sample = await readPrometheusMinute(backend, {
				query: observer.requests
					.replaceAll("$build", build)
					.replaceAll("$window", `${(atMs - fromMs) / 1000}s`),
				atMs,
			});
			return sample.ok ? sample.value : undefined;
		};
		const [stable, candidate] = await Promise.all([
			count(cohorts.baseline),
			count(cohorts.candidate),
		]);
		if (stable === undefined || candidate === undefined) return undefined;
		const requests = Math.round(stable + candidate);
		if (
			(stable + candidate) * window(durationMs) <
			CANARY_TRIAL_MIN_REQUESTS * (atMs - fromMs)
		)
			return undefined;
		const share = input.percent / 100;
		const near =
			candidate > 0 &&
			share > 0 &&
			Math.abs(candidate - share * requests) <=
				TOLERANCE * Math.sqrt(requests * share * (1 - share));
		return {
			source: observer.name,
			fromMs,
			atMs,
			candidatePercent: near
				? input.percent
				: requests > 0
					? (candidate * 100) / requests
					: 0,
			requests,
		};
	}

	function spent({ decided }: DeliveryProposal, now: number) {
		return (
			decided?.decision === "approved" &&
			(decided.decidedBy !== `user:${operator}` ||
				Date.parse(decided.decidedAt) + GRANT_MS <= now + durationMs)
		);
	}

	function granted(
		view: DeliveryProposal,
		request: CanaryTrialGrantRequest,
		used: number,
		lastClaimAtMs: number | null,
		now: number,
	): CanaryTrialGrant | undefined {
		const { proposal, decided, settled } = view;
		const { action, proposalId } = proposal;
		if (
			action.verb !== "canary-trial" ||
			decided?.decision !== "approved" ||
			settled?.outcome !== "applied"
		)
			return undefined;
		const issuedAtMs = Date.parse(decided.decidedAt);
		const expiresAtMs = issuedAtMs + GRANT_MS;
		if (spent(view, now)) return undefined;
		const reviewer = operator;
		const { subject } = request;
		const common = {
			tenant,
			owner: host.principal,
			policy: policyDigest,
			evidence: request.evidence ?? request.scope,
			observer: observer.name,
			capturedAt: subject.exposedAtMs,
			expiresAt: expiresAtMs,
			reviewer,
			incident: request.incident,
		};
		const approval = approvalOf({
			...common,
			campId: subject.campId,
			buildId: subject.buildId,
			scope: request.scope,
		});
		const recorded = approvalOf({
			...common,
			campId: action.campId,
			buildId: proposal.buildId,
			scope: action.scope,
		});
		checkAgentApproval(approval, now);
		const id = checkAgentAuthority(
			{
				current: () => ({
					grant: {
						id: proposalId,
						taskDigest: recorded.proposal.taskDigest,
						environmentDigest: action.scope,
						action: "reverse",
						ceiling: "apply",
						opensAtMs: issuedAtMs,
						closesAtMs: expiresAtMs,
						expiresAtMs,
						cap: 1,
						cooldownMs: CANARY_TRIAL_COOLDOWN_MS,
					},
					policy: policyDigest,
					head: agentProposalDigest(recorded.proposal),
					confident: true,
					invalidatedAtMs: 0,
					used,
					lastClaimAtMs,
				}),
				verify: () => ({
					principal: observer.name,
					reviewer,
					reviewerKind: "user",
					proposalDigest: agentProposalDigest(recorded.proposal),
					testedReversal: REVERSAL,
					verifiedAtMs: Math.max(subject.exposedAtMs, issuedAtMs),
					expiresAtMs,
				}),
				consume: () => false,
				verifyReceipt: () => undefined,
			},
			approval,
			now,
		);
		return id === undefined
			? undefined
			: {
					id,
					owner: reviewer,
					mode: action.mode,
					scope: action.scope,
					issuedAtMs,
					expiresAtMs,
				};
	}

	async function authorize(
		request: CanaryTrialGrantRequest,
		ctx: CdContext,
	): Promise<CanaryTrialGrant | "denied" | undefined> {
		const now = ctx.now();
		if (polled?.key === request.scope && now < polled.atMs + POLL_MS)
			return polled.answer;
		polled = { key: request.scope, atMs: now };
		const { campId, promotionId } = request.subject;
		const views = (await cd.deliveryActions.proposals()).filter(
			({ proposal: { action, proposedBy }, state }) =>
				state !== "expired" &&
				action.verb === "canary-trial" &&
				action.id === promotionId &&
				action.campId === campId &&
				action.mode === request.mode &&
				action.scope === request.scope &&
				proposedBy === `${AGENT.kind}:${AGENT.id}`,
		);
		if (views.some(({ state }) => state === "rejected")) {
			polled = { key: request.scope, atMs: now, answer: "denied" };
			return "denied";
		}
		const open = views.find((view) => !spent(view, now));
		if (open) {
			const { attempts } = await readCanaryTrials(store, tenant, campId);
			const grant = granted(
				open,
				request,
				attempts.filter(({ grantId }) => grantId === open.proposal.proposalId)
					.length,
				attempts.at(-1)?.reservedAtMs ?? null,
				now,
			);
			if (grant) polled = { key: request.scope, atMs: now, answer: grant };
			return grant;
		} else {
			const proposed = await cd.deliveryActions.dispatch(
				{
					verb: "canary-trial",
					id: promotionId,
					campId,
					mode: request.mode,
					scope: request.scope,
					reason: `Reduce this canary from ${CANARY_TRIAL_PERCENT}% to 0% once for ${durationMs / 1000} s${request.mode === "manual" ? " for the regression seen now" : " if its error rate regresses"}`,
					idempotencyKey: sha256(
						JSON.stringify([
							request.scope,
							...views.map(({ proposal }) => proposal.proposalId).sort(),
						]),
					),
				},
				ctx,
			);
			if (!proposed.ok)
				throw new Error(proposed.reasons[0]?.code ?? "canary-trial-unproposed");
		}
		return undefined;
	}

	return {
		campId: asCamp(declared.camp),
		environment: "staging",
		agent: AGENT,
		operator,
		observer: observer.name,
		policyDigest,
		mode,
		durationMs,
		advise,
		measure,
		authorize,
	};
}
