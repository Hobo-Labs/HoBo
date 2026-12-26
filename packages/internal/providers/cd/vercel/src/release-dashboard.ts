import { createHash } from "node:crypto";
import type { FeedRequest, FeedResponse } from "@hobo/cd-core";
import {
	isReleaseBreach,
	isReleaseHistory,
	isReleaseTrail,
	isVerifiedRevision,
	isWindowHold,
	keepSetCommand,
	type ReleaseBreach,
	type ReleaseTrail,
	type VerifiedRevision,
	type WindowHold,
} from "@hobo/cd-core/service";
import type { CdHost } from "@hobo/cli/cd-platform";
import { z } from "zod";
import { CD_TOPOLOGY_PATH, escapeHtml } from "./dashboard-html.js";
import { migrationHistory } from "./release-trails.js";

const limit = 20;
const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/u);
const cursorPattern = z
	.string()
	.regex(/^[1-9][0-9]{0,19}\.sha256:[0-9a-f]{64}\.[A-Za-z0-9_-]{43}$/u);
const label = z
	.string()
	.min(1)
	.max(256)
	.transform((value) =>
		/(?:bearer\s|(?:token|password|secret|key)=|:\/\/|gh[pousr]_|github_pat_|eyJ[\w-]+\.eyJ)/iu.test(
			value,
		)
			? "Redacted"
			: value,
	);
const redacted = <T extends VerifiedRevision>(value: T): T => ({
	...value,
	version: label.parse(value.version),
	revision: label.parse(value.revision),
});
const timestamp = z.iso.datetime({ offset: true });
const summary = z.object({
	releaseId: digest,
	app: label,
	version: label,
	recordedAt: timestamp,
	withdrawn: z.boolean(),
});
const listing = z.object({
	v: z.literal(1),
	items: z.array(summary).max(limit),
	nextCursor: cursorPattern.optional(),
});
const target = z.object({
	stepId: label,
	targetId: digest,
	memberKey: label,
	revision: label,
	provider: label.optional(),
	campId: label.optional(),
	predecessorId: label.optional(),
	currentSetId: label.optional(),
	operationId: digest.optional(),
	dependencyIds: z.array(label).max(1024).optional(),
	recovery: label.optional(),
	unit: label.optional(),
	percent: z.number().int().min(0).max(100).optional(),
	assurance: label.optional(),
	evidenceRefs: z.array(digest).max(64),
	rolloutStatus: label.optional(),
	hold: z.custom<WindowHold>(isWindowHold).optional(),
	stable: z
		.custom<VerifiedRevision>(isVerifiedRevision)
		.transform(redacted)
		.optional(),
	breach: z
		.custom<ReleaseBreach>(isReleaseBreach)
		.transform((breach) => ({
			...breach,
			...(breach.previous && { previous: redacted(breach.previous) }),
		}))
		.optional(),
});
const detail = summary
	.extend({
		v: z.literal(1),
		planId: digest.optional(),
		operationId: digest.optional(),
		targetId: digest.optional(),
		stepId: label.optional(),
		state: z.enum(["accepted", "running", "uncertain", "cancelled"]).optional(),
		action: label.optional(),
		assurance: z.enum(["identical-bytes", "provider-revision", "unknown"]),
		health: z.enum(["unhealthy", "unknown", "stale", "healthy"]),
		desired: z.array(target).max(1024),
		reasons: z.array(label).max(32),
		nextActions: z.array(label).max(32),
		pendingApprovals: z.number().int().nonnegative().optional(),
		observed: z
			.object({
				targetId: digest,
				revision: label.optional(),
				currentVersion: label.optional(),
				previousVersion: label.optional(),
				observedAt: z.number().int().min(0).max(8640000000000000),
				exposure: z
					.object({
						numerator: z.number().int().nonnegative(),
						denominator: z.number().int().positive(),
						unit: label,
					})
					.refine((v) => v.numerator <= v.denominator)
					.optional(),
			})
			.optional(),
		trails: z.array(z.custom<ReleaseTrail>(isReleaseTrail)).max(200).optional(),
		timeline: z
			.array(
				z.object({
					type: label,
					position: z.string().regex(/^[1-9][0-9]{0,19}$/u),
					releaseId: digest,
					planId: digest.optional(),
					operationId: digest.optional(),
					at: timestamp,
				}),
			)
			.max(200),
	})
	.refine(
		(page) =>
			page.timeline.every((event) => event.releaseId === page.releaseId) &&
			isReleaseHistory(page),
	);
type Detail = z.infer<typeof detail>;
type Target = z.infer<typeof target>;
type Projection = Readonly<{ status: number; content: string }>;
const listPath = `${CD_TOPOLOGY_PATH}?view=releases`;
const link = (id: string) =>
	`${CD_TOPOLOGY_PATH}?release=${encodeURIComponent(id)}`;
const unavailable: Projection = {
	status: 503,
	content:
		'<p role="alert">Release data is unavailable. Try again in a moment.</p>',
};
function refusal(status: number): Projection {
	return [401, 403, 404].includes(status)
		? {
				status,
				content:
					'<p role="alert">This release view is unavailable. Check your operator access.</p>',
			}
		: unavailable;
}
function parse<T>(feed: FeedResponse, schema: z.ZodType<T>) {
	if (
		feed.status !== 200 ||
		!(feed.body instanceof Uint8Array) ||
		feed.body.length > 4 * 1024 * 1024
	)
		return;
	const result = z
		.object({ ok: z.literal(true), value: schema })
		.safeParse(JSON.parse(new TextDecoder().decode(feed.body)));
	return result.success ? result.data.value : undefined;
}
function monitor(
	path: string,
	latest?: Detail["timeline"][number],
	decisions = "",
) {
	const anchor = latest
		? ` data-release="${latest.releaseId}" data-after="${latest.position}" data-decisions="${decisions}"`
		: "";
	const state = latest
		? "Loading live updates…"
		: "Refresh to check for changes.";
	return `<div class="monitor"><span id="monitor" role="status" aria-live="polite"${anchor}>Snapshot · ${state}</span><a href="${escapeHtml(path)}">Refresh</a></div>`;
}
function when(iso: string) {
	return `<time datetime="${escapeHtml(iso)}">${escapeHtml(iso.replace("T", " ").replace(/(?:\.000)?Z$/u, " UTC"))}</time>`;
}
function listHtml(page: z.infer<typeof listing>, cursor: string | null) {
	const rows = page.items
		.map(
			(item) =>
				`<li class="stage"><div class="row"><h2><a href="${link(item.releaseId)}">${escapeHtml(item.app)} · ${escapeHtml(item.version)}</a></h2><span>${item.withdrawn ? "Withdrawn" : "Recorded"} · ${when(item.recordedAt)}</span></div><code>${item.releaseId}</code></li>`,
		)
		.join("");
	const next = page.nextCursor
		? `<a class="next" href="${listPath}&amp;cursor=${encodeURIComponent(page.nextCursor)}">Older releases</a>`
		: "";
	return (
		monitor(
			cursor ? `${listPath}&cursor=${encodeURIComponent(cursor)}` : listPath,
		) +
		(rows
			? `<ol class="stages">${rows}</ol>${next}`
			: '<p class="empty">No releases in this view.</p>')
	);
}
function reasonsFor(
	target: Target,
	facts: Detail,
	observed: Detail["observed"],
) {
	const breached = facts.desired.filter((item) => item.breach);
	return facts.reasons.filter((reason) => {
		if (reason === "OUTSIDE_WINDOW") return target.hold === reason;
		if (reason === "HEALTH_BREACH")
			return !!target.breach || (!!observed && facts.health === "unhealthy");
		if (reason === "RECOVERY_UNAVAILABLE")
			return (
				!breached.length ||
				(!!target.breach &&
					(!target.breach.previous ||
						breached.every((item) => item.breach?.previous)))
			);
		return true;
	});
}
const NO_SAMPLES =
	"No health samples arrive until a health source is connected. See Release health in CD.md.";
const stoppedSteps = new Map([
	["PAUSED", "This step is paused. Resume it to continue."],
	["POLICY", "The release policy holds this step. Review the plan."],
	["DEPENDENCY", "An earlier step must finish first."],
	["REVOKED", "Approval for this step was revoked. Propose a new plan."],
]);
function decision(
	target: Target,
	facts: Detail,
	observed: Detail["observed"],
	reasons: readonly string[],
) {
	if (target.rolloutStatus === "UNKNOWN_OUTCOME")
		return [
			"Held",
			keepSetCommand(target)
				? "The result of this step is unknown, and this plan cannot run again. Check what the destination serves. Run this on the CD host, then propose a new plan:"
				: "The result of this step is unknown, and this plan cannot run again. Check what the destination serves, then propose a new plan.",
		];
	if (facts.withdrawn)
		return ["Held", "This release was withdrawn. Select an eligible release."];
	if (target.rolloutStatus === "NOT_STARTED")
		return [
			"Held",
			"The host stopped before it sent anything. Nothing changed. Propose a new plan.",
		];
	if (facts.state === "uncertain")
		return ["Held", "Resolve the uncertain outcome before retrying."];
	if (facts.state === "cancelled")
		return [
			"Failed",
			"The step was cancelled. Review the timeline before retrying.",
		];
	if (target.breach?.previous?.restoredBy)
		return [
			"Recovered",
			"This revision failed its health policy. The previous healthy revision was restored.",
		];
	if (target.breach)
		return [
			"Failed",
			target.breach.previous && reasons.includes("RECOVERY_UNAVAILABLE")
				? "This revision failed its health policy. The previous healthy revision cannot be restored."
				: target.breach.previous
					? "This revision failed its health policy. Review recovery to the previous healthy revision."
					: "This revision failed its health policy. No previous healthy revision is recorded.",
		];
	if (reasons.includes("DENIED"))
		return ["Held", "A reviewer rejected this plan. Propose a new one."];
	if (observed && facts.health === "unhealthy")
		return ["Failed", "Unhealthy. Halt exposure and review recovery."];
	if (observed && facts.health === "stale")
		return ["Stale", "Refresh health evidence before continuing."];
	if (
		(facts.pendingApprovals ?? 0) > 0 ||
		reasons.includes("APPROVAL_REQUIRED")
	)
		return ["Held", "An independent approval is required."];
	if (reasons.includes("OUTSIDE_WINDOW"))
		return ["Held", "The change window is closed. Wait for it to open."];
	const stopped = stoppedSteps.get(target.rolloutStatus ?? "");
	if (stopped) return ["Held", stopped];
	if (observed && observed.revision !== target.revision)
		return ["Held", "The current revision differs. Verify the destination."];
	if (
		!observed &&
		target.rolloutStatus === "READY" &&
		target.stable?.releaseId === facts.releaseId &&
		target.stable.revision === target.revision &&
		reasons.every((reason) => reason === "HEALTH_UNKNOWN")
	)
		return [
			"Promoted",
			`This revision passed its health policy. ${NO_SAMPLES}`,
		];
	if (reasons.includes("HEALTH_UNKNOWN")) return ["Pending", NO_SAMPLES];
	if (reasons.includes("SOURCE_PENDING"))
		return ["Pending", "Wait for the provider to finish processing."];
	if (reasons.length)
		return ["Held", "Resolve the listed blockers before continuing."];
	if (!observed)
		return [
			"Pending",
			"Awaiting a provider observation. Check the step timeline.",
		];
	if (
		facts.state === "accepted" &&
		["restore", "shift-back", "recover"].includes(facts.action ?? "") &&
		facts.health === "healthy" &&
		target.predecessorId &&
		(observed.currentVersion === target.predecessorId ||
			observed.revision === target.predecessorId)
	)
		return ["Recovered", "The predecessor is healthy. Continue monitoring."];
	const exposure = observed.exposure;
	if (
		exposure &&
		exposure.numerator > 0 &&
		exposure.numerator < exposure.denominator
	)
		return ["Partial", "Partially available. Monitor the remaining audience."];
	if (facts.health !== "healthy" || !exposure || !exposure.numerator)
		return ["Pending", "Wait for current health and audience evidence."];
	return ["Healthy", "The revision is healthy. Continue monitoring."];
}
function fact(name: string, value: string) {
	return `<div><dt>${name}</dt><dd>${escapeHtml(value)}</dd></div>`;
}
function revisionFact(name: string, value: VerifiedRevision) {
	return `<div><dt>${name}</dt><dd><a href="${link(value.releaseId)}">${escapeHtml(value.version)}</a> · ${escapeHtml(value.revision)}</dd></div>`;
}
function lineage({ stable, breach }: Target) {
	const { previous } = breach ?? {};
	return [
		stable
			? revisionFact("Stable revision", stable)
			: fact("Stable revision", "None verified"),
		breach && fact("Failure reason", breach.reason),
		breach &&
			(previous
				? revisionFact("Previous healthy", previous)
				: fact("Previous healthy", "None recorded")),
		previous?.restoredBy && fact("Restored by plan", previous.restoredBy),
	]
		.filter(Boolean)
		.join("");
}
function trust(value: string | undefined) {
	if (value === "identical-bytes") return "Identical bytes";
	if (value === "provider-revision") return "Provider revision";
	return "Unknown";
}
function row(target: Target, facts: Detail) {
	const observed =
		facts.observed?.targetId === target.targetId ? facts.observed : undefined;
	const reasons = reasonsFor(target, facts, observed);
	const [status, reason] = decision(target, facts, observed, reasons);
	const current = observed?.exposure;
	const recovery =
		target.recovery &&
		target.recovery !== "unavailable" &&
		facts.nextActions.includes("recover") &&
		facts.state !== "uncertain" &&
		facts.health !== "stale" &&
		!facts.withdrawn
			? `Eligible · ${target.recovery}`
			: "Unavailable";
	const keepSet = keepSetCommand(target);
	const command = keepSet ? ` <code>${escapeHtml(keepSet)}</code>` : "";
	const blockers = reasons.length ? ` · ${escapeHtml(reasons.join(", "))}` : "";
	const source =
		[target.provider, target.campId].filter(Boolean).join(" · ") || "Unknown";
	const dependencies = target.dependencyIds?.join(", ");
	const evidence = target.evidenceRefs.length
		? target.evidenceRefs.join(" · ")
		: "None";
	const history = lineage(target);
	const html = `<li class="stage"><div class="row"><h3>${escapeHtml(target.memberKey)} · ${escapeHtml(target.stepId)}</h3><span class="release-state" data-state="${status}">${status}</span></div>
 <p>${reason}${command}${blockers}</p><dl class="facts">
 ${fact("Source", source)}
 ${fact("Requested", target.percent === undefined ? "Unknown" : `${target.percent}% ${target.unit ?? "unknown"}`)}
 ${fact("Observed", current ? `${current.numerator} / ${current.denominator} ${current.unit}` : "Unknown")}
 ${fact("Current", observed?.currentVersion ?? "Unknown")}
 ${fact("Proposed", facts.version)}
 ${fact("Predecessor", target.predecessorId ?? "Unknown")}
 ${fact("Current revision", observed?.revision ?? "Unknown")}
 ${fact("Proposed revision", target.revision)}
 ${history}
 ${fact("Operation", facts.operationId ?? "No operation recorded")}
 ${fact("Next actions", facts.nextActions.join(", ") || "None")}
 ${fact("Trust", trust(target.assurance))}
 ${fact("Dependencies", dependencies === undefined ? "Unknown" : dependencies || "None")}
 ${fact("Recovery", recovery)}
 <div><dt>Health evidence</dt><dd>${observed ? `${facts.health} · ${when(new Date(observed.observedAt).toISOString())}` : "Not yet observed"}</dd></div>
 </dl><details><summary>Target and evidence for ${escapeHtml(target.stepId)}</summary><dl class="facts">${fact("Target", target.targetId)}${fact("Evidence references", evidence)}</dl></details></li>`;
	return { html, decision: [status, reason, command, blockers, history] };
}
function detailsHtml(
	plan: Detail,
	operations: readonly Detail[],
	limited: boolean,
	trails = plan.trails ?? [],
) {
	const rows = plan.desired.map((target) =>
		row(
			target,
			operations.find(
				(op) => op.targetId === target.targetId && op.stepId === target.stepId,
			) ?? plan,
		),
	);
	const targets = rows.map(({ html }) => html).join("");
	const decisions = createHash("sha256")
		.update(JSON.stringify(rows.map(({ decision }) => decision)))
		.digest("hex");
	const timeline = plan.timeline
		.map((item) => {
			const op = operations.find((o) => item.operationId === o.operationId);
			return `<li>${when(item.at)}${escapeHtml(item.type)}${op?.stepId ? ` · ${escapeHtml(op.stepId)}` : ""}</li>`;
		})
		.join("");
	const last = plan.timeline.at(-1);
	const newest = trails.at(-1);
	const cursor =
		newest && BigInt(newest.position) > BigInt(last?.position ?? "0")
			? newest
			: last;
	return `${monitor(link(plan.releaseId), cursor, decisions)}<div class="summary"><div class="row"><h2>${escapeHtml(plan.app)} · ${escapeHtml(plan.version)}</h2><strong>${plan.withdrawn ? "Withdrawn" : trust(plan.assurance)}</strong></div>
 <code>${plan.releaseId}</code>${plan.planId ? `<p>Plan <code>${plan.planId}</code></p>` : ""}<p>Recorded ${when(plan.recordedAt)}</p></div>
 <h2>Targets</h2>${limited ? '<p class="empty">Showing observations for the eight most recent operations. Older observations may be unavailable.</p>' : ""}
 ${targets ? `<ol class="stages">${targets}</ol>` : '<p class="empty">No proposed targets yet.</p>'}
 ${migrationHistory(trails, when)}
 <h2>Step timeline</h2>${timeline ? `<ol class="history">${timeline}</ol>` : '<p class="empty">No activity yet.</p>'}`;
}
export async function releaseDashboard(
	host: Pick<CdHost, "handle">,
	request: FeedRequest,
	signal: AbortSignal,
	search: URLSearchParams,
): Promise<Projection> {
	const invalid = {
		status: 400,
		content: '<p role="alert">Choose a valid release or release page.</p>',
	};
	const releaseId = search.get("release");
	const cursor = search.get("cursor");
	if (
		[...search.keys()].some(
			(k) =>
				search.getAll(k).length !== 1 ||
				!["view", "release", "cursor"].includes(k),
		) ||
		(search.has("view") && search.get("view") !== "releases") ||
		(releaseId !== null &&
			(!digest.safeParse(releaseId).success || cursor !== null)) ||
		(cursor !== null && !cursorPattern.safeParse(cursor).success)
	)
		return invalid;
	const read = (path: string) =>
		host.handle(
			{
				method: "GET",
				headers: request.headers,
				body: new Uint8Array(),
				path: `/v1/cd/${path}`,
			},
			signal,
		);
	try {
		if (releaseId === null) {
			const response = await read(
				`releases?limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
			);
			const page = parse(response, listing);
			return page
				? { status: 200, content: listHtml(page, cursor) }
				: refusal(response.status);
		}
		const response = await read(`releases/${releaseId}`);
		const release = parse(response, detail);
		if (!release || release.releaseId !== releaseId)
			return refusal(response.status);
		const events = [...release.timeline].reverse();
		const planId =
			events.find((e) => e.type === "release.PlanAccepted")?.planId ??
			events.find((e) => e.planId)?.planId;
		if (!planId)
			return { status: 200, content: detailsHtml(release, [], false) };
		const sameRelease = (value: Detail) =>
			value.releaseId === releaseId &&
			value.app === release.app &&
			value.version === release.version &&
			value.planId === planId &&
			value.timeline.at(-1)?.position === events[0]?.position &&
			value.withdrawn === release.withdrawn;
		const planResponse = await read(`plans/${planId}`);
		const plan = parse(planResponse, detail);
		if (!plan || !sameRelease(plan)) return refusal(planResponse.status);
		const ids = new Set(
			[...plan.timeline]
				.reverse()
				.flatMap((e) =>
					e.releaseId === releaseId && e.planId === planId && e.operationId
						? [e.operationId]
						: [],
				),
		);
		const operations: Detail[] = [];
		for (const id of [...ids].slice(0, 8)) {
			const opResponse = await read(`operations/${id}`);
			const op = parse(opResponse, detail);
			if (
				!op ||
				!sameRelease(op) ||
				op.operationId !== id ||
				!plan.desired.some(
					(t) => t.stepId === op.stepId && t.targetId === op.targetId,
				)
			)
				return refusal(opResponse.status);
			operations.push(op);
		}
		return {
			status: 200,
			content: detailsHtml(
				plan,
				operations,
				ids.size > 8,
				release.trails ?? [],
			),
		};
	} catch {
		return unavailable;
	}
}
