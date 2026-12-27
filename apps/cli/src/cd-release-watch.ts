import { create } from "@bufbuild/protobuf";
import {
	CampManagement,
	type CampTopology,
	type CredentialResolver,
	type NotificationPort,
	ReasonRecordSchema,
	type Refusal,
	type SetId,
} from "@hobo/cd-core";
import type { ComposedContinuousDelivery } from "@hobo/cd-core/compose";
import { asCamp } from "@hobo/cd-core/rollout";
import type {
	ReleaseIncidentNotice,
	ReleaseWatchOptions,
} from "@hobo/cd-core/telemetry";
import { assertAllowedEndpoint, type HttpTransport } from "@hobo/core";
import {
	checkCdReleaseWatch,
	type ParsedCdReleaseWatch,
} from "./_generated/cue/hobo/parse.js";
import { releaseErrorReader, releasePair } from "./cd-release-signals.js";
import type { YardRoute } from "./cd-yard-routes.js";

const AGENT = { kind: "agent", id: "release-watch" } as const;
const PROBE_TIMEOUT_MS = 5_000;
const PROBE_MAX_BYTES = 1_024;

export type DeclaredReleaseWatch = ParsedCdReleaseWatch;

type Declared = Readonly<{ camp: string }>;

function probeEgress(availability: DeclaredReleaseWatch["availability"]) {
	const urls = [availability.baseline, availability.candidate].map(
		(url) => new URL(url),
	);
	return {
		allowedHosts: [...new Set(urls.map(({ hostname }) => hostname))],
		allowedPathPrefixes: [...new Set(urls.map(({ pathname }) => pathname))],
		allowedPorts: [...new Set(urls.map(({ port }) => port || "443"))],
		maxTimeoutMs: PROBE_TIMEOUT_MS,
		maxResponseBytes: PROBE_MAX_BYTES,
	};
}

function probeUrls(
	availability: DeclaredReleaseWatch["availability"],
	index: number,
) {
	try {
		const egress = probeEgress(availability);
		return [availability.baseline, availability.candidate].map(
			(url) => assertAllowedEndpoint(url, egress).href,
		);
	} catch {
		throw new TypeError(
			`releaseWatches[${index}] has an availability URL that cannot be probed`,
		);
	}
}

export function parseReleaseWatches(
	declared: readonly unknown[],
): readonly DeclaredReleaseWatch[] {
	const camps = new Set<string>();
	return declared.map((entry, index) => {
		const checked = checkCdReleaseWatch(entry);
		if (!checked.ok)
			throw new TypeError(`releaseWatches[${index}] is not a release watch`);
		const { camp, availability } = checked.value;
		const [baseline, candidate] = probeUrls(availability, index);
		if (baseline === candidate)
			throw new TypeError(
				`releaseWatches[${index}] needs a different URL for each version`,
			);
		if (camps.has(camp))
			throw new TypeError(`releaseWatches[${index}] repeats a Camp`);
		camps.add(camp);
		return checked.value;
	});
}

export function releaseWatchRefusal(
	declared: readonly DeclaredReleaseWatch[],
	host: Readonly<{
		camps: readonly CampTopology[];
		routes: ReadonlyMap<string, YardRoute> | undefined;
		trials: readonly Declared[];
		simulate: boolean;
		enrolled: boolean;
		sqlite: boolean;
	}>,
): string | undefined {
	if (declared.length === 0) return undefined;
	if (host.enrolled) return "The release host cannot run release watches.";
	if (host.simulate) return "A simulated host cannot run release watches.";
	if (!host.sqlite) return "Release watches need the SQLite CD journal.";
	for (const { camp, response } of declared) {
		const target = host.camps.find(({ campId }) => campId === camp);
		if (!target) return `Release watch Camp ${camp} is not declared.`;
		if (target.management !== CampManagement.MANAGED)
			return `Release watch Camp ${camp} is not managed by this host.`;
		if (!host.routes?.get(camp)?.traffic)
			return `Release watch Camp ${camp} has no Station traffic route.`;
		if (response === "supervised" && target.envType !== "staging")
			return `Release watch Camp ${camp} is not a staging Camp, so its response must be observe.`;
		if (host.trials.some((trial) => trial.camp === camp))
			return `Camp ${camp} has both a canary trial and a release watch.`;
	}
	return undefined;
}

export function unpagedWatch(
	declared: readonly DeclaredReleaseWatch[],
	paging: boolean,
): string | undefined {
	const waiting = declared.find(({ notify }) => notify === "on-call");
	return waiting && !paging
		? `Release watch Camp ${waiting.camp} pages on call, and on-call paging is not configured. Set the HOBO_CD_ON_CALL_* and HOBO_CD_PAGERDUTY_* values, or use notify: "log".`
		: undefined;
}

function report(
	event: string,
	detail: Readonly<Record<string, string | number | undefined>>,
): void {
	process.stderr.write(
		`${JSON.stringify({ level: "warn", event, ...detail })}\n`,
	);
}

function unavailableAbort(): Refusal {
	return {
		ok: false,
		reasons: [
			create(ReasonRecordSchema, {
				code: "release-watch-abort-unavailable",
				message: "A release watch can only stop its own live staging canary.",
				remediation:
					"Check the current traffic split and all targets of the promotion before intervening.",
			}),
		],
	};
}

async function liveAbort(
	cd: ComposedContinuousDelivery,
	id: string,
	watches: readonly DeclaredReleaseWatch[],
) {
	const promotion = await cd.promotions.get(
		id as Parameters<typeof cd.promotions.get>[0],
	);
	if (promotion?.targetCampIds.length !== 1) return false;
	const [camp] = promotion.targetCampIds;
	if (
		!camp ||
		!watches.some(
			(watch) => watch.camp === camp && watch.response === "supervised",
		)
	)
		return false;
	const campId = asCamp(camp);
	const [target, set] = await Promise.all([
		cd.rollouts.trials.live(campId),
		cd.desired.current(campId),
	]);
	return (
		target?.plan.promotionId === id &&
		target.buildId === promotion.buildId &&
		set?.buildId === target.buildId
	);
}

export function guardWatchApprovals(
	cd: ComposedContinuousDelivery,
	watches: readonly DeclaredReleaseWatch[],
): ComposedContinuousDelivery {
	const actions = cd.deliveryActions;
	const deliveryActions: ComposedContinuousDelivery["deliveryActions"] = {
		...actions,
		async dispatch(action, ctx, scope) {
			if (action.verb === "approve" && action.id.startsWith("proposal_")) {
				const view = (await actions.proposals()).find(
					({ proposal }) => proposal.proposalId === action.id,
				);
				if (
					view &&
					!view.settled &&
					view.proposal.proposedBy === `${AGENT.kind}:${AGENT.id}` &&
					view.proposal.action.verb === "abort" &&
					!(await liveAbort(cd, view.proposal.action.id, watches))
				)
					return unavailableAbort();
			}
			return actions.dispatch(action, ctx, scope);
		},
	};
	return Object.freeze({
		...cd,
		deliveryActions: Object.freeze(deliveryActions),
	});
}

export function releaseWatchOptions(
	declared: DeclaredReleaseWatch,
	host: Readonly<{
		cd: ComposedContinuousDelivery;
		environment: string;
		http: HttpTransport;
		credentials: CredentialResolver;
		page: Readonly<{ channel: string; port: NotificationPort }> | undefined;
	}>,
): ReleaseWatchOptions {
	const { cd, environment, http, page } = host;
	const { camp, errors, availability, reconciliation } = declared;
	const campId = asCamp(camp);
	return {
		campId,
		environment,
		response: declared.response ?? "observe",
		agent: AGENT,
		limits: {
			errors: errors.limit,
			minRequests: errors.minRequests,
			lagSeconds: reconciliation.maxLagSeconds,
		},
		availability: {
			...availability,
			http,
			egress: probeEgress(availability),
		},
		async live() {
			const [target, set] = await Promise.all([
				cd.rollouts.trials.live(campId),
				cd.desired.current(campId),
			]);
			if (!target || !set?.predecessorSetId || set.buildId !== target.buildId)
				return undefined;
			const prior = await cd.desired.get(set.predecessorSetId as SetId);
			const { promotionId } = target.plan;
			const pair =
				prior && (await releasePair(cd, { campId, promotionId }, set, prior));
			return pair && { ...pair, exposedAtMs: target.exposedAtMs };
		},
		errors: releaseErrorReader(errors, host),
		async notify(notice, ctx) {
			const { key, incident, signal } = notice;
			report("hobo_cd_release_incident", { camp, incident, signal, key });
			if (declared.notify === "on-call" && page)
				await page.port.notify(
					{
						channel: page.channel,
						subject: `Release incident on ${camp}: ${signal ?? "unknown"}`,
						body: { idempotencyKey: key, ...noticeBody(notice) },
					},
					ctx,
				);
		},
		actions: {
			proposals: cd.deliveryActions.proposals,
			withdraw: cd.deliveryActions.withdraw,
			async propose(action, ctx) {
				if (
					action.verb !== "abort" ||
					!(await liveAbort(cd, action.id, [declared]))
				)
					return unavailableAbort();
				return cd.deliveryActions.propose(action, ctx);
			},
		},
		onOutcome({ incident, signal, result, detectedAtMs, endedAtMs }) {
			report("hobo_cd_release_incident_ended", {
				camp,
				incident,
				signal,
				result,
				detectedAt: new Date(detectedAtMs).toISOString(),
				endedAt: new Date(endedAtMs).toISOString(),
				seconds: Math.round((endedAtMs - detectedAtMs) / 1000),
			});
		},
	};
}

function noticeBody({
	campId,
	incident,
	signal,
	subject,
}: ReleaseIncidentNotice) {
	return {
		camp: campId,
		...(incident && { incident }),
		...(signal && { signal }),
		...(subject && {
			service: subject.service,
			promotion: subject.deployment.candidate.promotionId,
			newBuild: subject.deployment.candidate.digest,
			oldBuild: subject.deployment.baseline.digest,
		}),
	};
}
