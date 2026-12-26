import {
	CLOUD_EVENTS,
	changedSinceLastDeployed,
	computeDrift,
	type DeploymentChangeSet,
	type DeploymentViewRow,
	type DriftReport,
	deploymentViewProjection,
	desiredSpecHash,
	planDeploymentChangesFromRecorded,
	type RecordedResource,
	type ResourceLifecycle,
	type ResourcePlan,
	recordedResources,
	type TopologyNode,
	type TopologyViewRow,
	topologyViewProjection,
} from "@hobo/control-plane";
import type { Organizations } from "@hobo/control-plane/organizations";
import type { EventEnvelope } from "@hobo/core";
import { isJsonObject, isJsonString } from "@hobo/core/json";
import {
	type ConsolePage,
	type ConsolePath,
	ConsoleRefusal,
} from "../console.js";
import type { ConsoleSession } from "../console-session.js";
import { type Markup, markup } from "../markup.js";
import { type Stage, stageList } from "../stages.js";
import { widget } from "./widget.js";

const LIST = "/console/deployments";
const QUIET_MS = 30 * 60_000;

const STATUS = {
	requested: "Requested",
	planned: "Planned",
	rejected: "Rejected",
	deployed: "Deployed",
	"rolling-back": "Rolling back",
	pruning: "Removing resources",
	"rolled-back": "Rolled back",
	"needs-human": "Needs attention",
} as const satisfies Record<DeploymentViewRow["status"], string>;

const LIFECYCLE = {
	provisioning: "Provisioning",
	provisioned: "Provisioned",
	failed: "Failed",
	"reconciliation-required": "Outcome unknown",
	destroying: "Destroying",
	destroyed: "Destroyed",
} as const satisfies Record<ResourceLifecycle, string>;

const UNFINISHED: ReadonlySet<DeploymentViewRow["status"]> = new Set([
	"requested",
	"rolling-back",
	"pruning",
]);

const DRIFT = {
	"in-sync": "Matches",
	converging: "In progress",
	"out-of-sync": "Differs",
	unknown: "Not known",
} as const satisfies Record<DriftReport["status"], string>;

const clock = new Intl.DateTimeFormat("en-GB", {
	day: "numeric",
	month: "short",
	year: "numeric",
	hour: "2-digit",
	minute: "2-digit",
	timeZone: "UTC",
});

type ListingOrganization = Awaited<ReturnType<Organizations["list"]>>[number];
type DeploymentHistory = (
	project: string,
	organization: ListingOrganization,
) => AsyncIterable<EventEnvelope>;

type Recorded = Readonly<{
	view: DeploymentViewRow;
	topology: TopologyViewRow | undefined;
	events: readonly EventEnvelope[];
	sincePlan: readonly EventEnvelope[];
	plans: readonly ResourcePlan[];
	resources: ReadonlyMap<string, RecordedResource>;
	changes: DeploymentChangeSet["changes"];
	recordedAt: string;
}>;

const deploymentPath = (project: string): ConsolePath =>
	`${LIST}/${encodeURIComponent(project)}`;

const inFlight = (lifecycle: ResourceLifecycle | undefined) =>
	lifecycle === "provisioning" || lifecycle === "destroying";

const quiet = (ts: string, now: number) => !(now - Date.parse(ts) <= QUIET_MS);

function stamp(ts: string): Markup {
	return markup`<time datetime="${ts}">${clock.format(new Date(ts))} UTC</time>`;
}

async function readRecorded(
	history: DeploymentHistory,
	project: string,
	organization: ListingOrganization,
	tenant: string,
): Promise<Recorded | undefined> {
	const events: EventEnvelope[] = [];
	for await (const event of history(project, organization)) events.push(event);
	const last = events.at(-1);
	if (last === undefined || events.some((event) => event.tenant !== tenant))
		return undefined;
	const view = deploymentViewProjection.get(
		deploymentViewProjection.fold(events),
		project,
	);
	if (view === undefined) return undefined;
	const resources = recordedResources(events);
	return {
		view,
		topology: topologyViewProjection.get(
			topologyViewProjection.fold(events),
			project,
		),
		events,
		sincePlan: events.slice(
			events
				.map(
					({ type }) =>
						type === CLOUD_EVENTS.DeploymentPlanned ||
						type === CLOUD_EVENTS.DeploymentReopened,
				)
				.lastIndexOf(true) + 1,
		),
		plans: events
			.filter(({ type }) => type === CLOUD_EVENTS.DeploymentPlanned)
			.flatMap(
				(event) =>
					deploymentViewProjection.get(
						deploymentViewProjection.fold([event]),
						project,
					)?.plan?.resources ?? [],
			),
		resources,
		changes: view.plan
			? planDeploymentChangesFromRecorded(view.plan, resources).changes
			: [],
		recordedAt: last.ts,
	};
}

const named = (view: DeploymentViewRow, lifecycle: ResourceLifecycle) =>
	Object.keys(view.resources).filter(
		(name) => view.resources[name] === lifecycle,
	);

function headline(view: DeploymentViewRow): string {
	const states = Object.values(view.resources);
	return view.status === "deployed" &&
		states.length > 0 &&
		states.every((state) => state === "destroyed")
		? "Removed"
		: STATUS[view.status];
}

function factsAbout(events: readonly EventEnvelope[], resource: string) {
	return events.flatMap(({ type, ts, data }) =>
		isJsonObject(data) &&
		(data.resourceId === resource ||
			(Array.isArray(data.resources) && data.resources.includes(resource)))
			? [{ type, ts, data }]
			: [],
	);
}

function openChanges({ changes, view }: Recorded) {
	return changes.filter(
		({ action, resourceId }) =>
			action === "create" ||
			action === "update" ||
			(action === "retain" &&
				view.plan?.resources.some(({ name }) => name === resourceId)),
	);
}

function unfinished(recorded: Recorded): boolean {
	const { view, events, sincePlan } = recorded;
	return (
		UNFINISHED.has(view.status) ||
		Object.values(view.resources).some(inFlight) ||
		(view.status === "planned" &&
			(openChanges(recorded).length > 0 || changedSinceLastDeployed(events)) &&
			!named(view, "failed").some((resource) =>
				factsAbout(sincePlan, resource).some(
					({ type }) => type === CLOUD_EVENTS.ResourceFailed,
				),
			))
	);
}

const stale = (recorded: Recorded, now: number) =>
	unfinished(recorded) && quiet(recorded.recordedAt, now);

const specOf = (name: string, { plans, resources }: Recorded) =>
	plans.find(
		(plan) =>
			plan.name === name &&
			desiredSpecHash(plan) === resources.get(name)?.specHash,
	);

function placements(name: string, evidence: Recorded): Stage["rows"] {
	const { view, sincePlan, resources } = evidence;
	const row = (provider: string, spec: ResourcePlan | undefined) =>
		[
			provider,
			markup`${spec?.region ?? "Not recorded"}`,
			markup`${spec?.port ?? "Not recorded"}`,
		] as const;
	const recorded = resources.get(name);
	const held =
		recorded?.state === "Provisioned" ||
		recorded?.state === "Destroying" ||
		recorded?.hasProvisionedBaseline === true;
	const placed = held ? specOf(name, evidence) : undefined;
	const provider = placed?.provider ?? recorded?.providerId;
	const planned =
		recorded?.state === "Destroyed" && factsAbout(sincePlan, name).length > 0
			? undefined
			: view.plan?.resources.find((plan) => plan.name === name);
	const rows: Stage["rows"][number][] = [];
	if (held) rows.push(row(provider ?? "Not recorded", placed));
	if (
		planned !== undefined &&
		(!held ||
			planned.provider !== provider ||
			(placed !== undefined &&
				(planned.region !== placed.region || planned.port !== placed.port)))
	)
		rows.push(row(`${planned.provider} (planned)`, planned));
	return rows;
}

function dependencies(
	{ id, label }: TopologyNode,
	{ edges }: TopologyViewRow,
	recorded: Recorded,
): readonly string[] {
	const spec =
		recorded.view.plan?.resources.find(({ name }) => name === label) ??
		specOf(label, recorded);
	return (
		spec?.deps ??
		edges
			.filter(({ from, kind }) => kind === "binding" && from === id)
			.map(({ to }) => to.slice("resource:".length))
	);
}

function resourceState(
	{ label, lifecycle }: TopologyNode,
	events: readonly EventEnvelope[],
	now: number,
): Markup {
	const recorded = factsAbout(events, label).at(-1)?.ts;
	if (lifecycle === undefined || recorded === undefined)
		return markup`<p class="alert">Missing: nothing is recorded about what happened to this resource.</p>`;
	const state = markup`<p><strong>${LIFECYCLE[lifecycle]}</strong> · recorded ${stamp(recorded)}</p>`;
	return inFlight(lifecycle) && quiet(recorded, now)
		? markup`${state}<p class="alert">Stale: nothing newer is recorded, so this state may be out of date.</p>`
		: state;
}

function resourceStage(
	node: TopologyNode,
	topology: TopologyViewRow,
	recorded: Recorded,
	now: number,
): Stage {
	return {
		name: node.label,
		upstream: dependencies(node, topology, recorded).map((name) => ({
			kind: "Uses",
			name,
			stage: true,
		})),
		rows: placements(node.label, recorded),
		details: resourceState(node, recorded.events, now),
	};
}

function topologySection(recorded: Recorded, now: number): Markup {
	const { topology, view } = recorded;
	const planned = view.plan?.resources.map(({ name }) => name);
	const resources =
		topology?.nodes.filter(
			({ kind, label, lifecycle }) =>
				kind === "resource" &&
				(lifecycle !== undefined || planned?.includes(label) !== false),
		) ?? [];
	const list =
		topology === undefined || resources.length === 0
			? markup`<p>No resources are recorded for this deployment yet.</p>`
			: stageList(
					resources.map((node) => resourceStage(node, topology, recorded, now)),
					{
						table: "placement",
						columns: ["Provider", "Region", "Port"],
						noUpstream: "Uses no other resource",
						noRows: "No current placement.",
					},
				);
	return markup`<section aria-labelledby="topology"><h2 id="topology">Topology</h2>${list}</section>`;
}

function attention({ view, events }: Recorded): readonly Markup[] {
	const { status, rejection, rollback, reconciliations = {} } = view;
	const notes = Object.entries(reconciliations).map(
		([resource, { reason }]) =>
			markup`<li><h3>${resource}</h3><p>HoBo does not know whether its last change took effect: ${reason}</p></li>`,
	);
	for (const resource of named(view, "failed")) {
		const reason = factsAbout(events, resource)
			.filter(({ type }) => type === CLOUD_EVENTS.ResourceFailed)
			.at(-1)?.data.reason;
		notes.push(
			markup`<li><h3>${resource} failed</h3><p>${isJsonString(reason) ? reason : "No reason is recorded."}</p></li>`,
		);
	}
	if (status === "rejected" && rejection !== undefined)
		notes.push(
			markup`<li><h3>Plan rejected</h3><p>${rejection.reason}</p></li>`,
			...rejection.remediations.map(
				({ resource, remediation }) =>
					markup`<li><h3>${resource}</h3><p>${remediation}</p></li>`,
			),
		);
	if (
		rollback !== undefined &&
		(status === "rolled-back" || status === "rolling-back")
	)
		notes.push(
			markup`<li><h3>${STATUS[status]}</h3><p>${rollback.reason}</p></li>`,
		);
	return notes;
}

const pending = (recorded: Recorded) =>
	openChanges(recorded).filter(
		({ resourceId }) =>
			recorded.resources.get(resourceId)?.state === "Provisioned",
	);

function planHeadline({ status }: DriftReport, recorded: Recorded): string {
	const open = pending(recorded);
	if (status !== "in-sync" || open.length === 0) return DRIFT[status];
	return open.some(({ action }) => action === "update")
		? "Changes pending"
		: DRIFT.unknown;
}

function planCheck({ status, findings }: DriftReport, recorded: Recorded) {
	const text = {
		"in-sync": "Every planned resource is recorded as provisioned.",
		converging: "Some planned resources are still in progress.",
		"out-of-sync": "The recorded resources differ from the plan:",
		unknown:
			"The record does not allow a comparison between the plan and the resources.",
	}[status];
	const rows = [
		...findings.map(({ detail }) => detail),
		...pending(recorded).map(({ action, resourceId }) =>
			action === "update"
				? `${resourceId} is provisioned, but the newest plan changes it and that change is not recorded as applied`
				: `${resourceId} is provisioned, but its specification is not recorded, so it cannot be compared with the plan`,
		),
	].map((detail) => markup`<li>${detail}</li>`);
	return markup`<section aria-labelledby="plan"><h2 id="plan">Plan check</h2><p>${text}</p>${rows.length > 0 ? markup`<ul class="list">${rows}</ul>` : undefined}</section>`;
}

function deploymentBody(recorded: Recorded, now: number): Markup {
	const { view, recordedAt } = recorded;
	const drift = computeDrift(view);
	const observedAtMs = Date.parse(recordedAt);
	const provisioned = Object.values(view.resources).filter(
		(lifecycle) => lifecycle === "provisioned",
	).length;
	const widgets = [
		widget(
			{ id: "status", title: "Status", kind: "status", source: "inspect" },
			{ observedAtMs, headline: headline(view) },
		),
		widget(
			{
				id: "provisioned",
				title: "Provisioned resources",
				kind: "count",
				source: "inspect",
			},
			{ observedAtMs, value: provisioned },
		),
		widget(
			{ id: "drift", title: "Plan check", kind: "status", source: "drift" },
			{
				observedAtMs,
				headline: planHeadline(drift, recorded),
			},
		),
	];
	const notes = attention(recorded);
	return markup`${
		stale(recorded, now)
			? markup`<p class="alert">Stale: this deployment had unfinished work when its last change was recorded, and nothing has been recorded for over 30 minutes. The status below may be out of date.</p>`
			: undefined
	}<p>Last change recorded ${stamp(recordedAt)}. This page shows what HoBo recorded during deployment. It does not measure whether the application is healthy now.</p>${
		view.status === "planned" &&
		drift.status === "in-sync" &&
		!unfinished(recorded)
			? markup`<p>Every resource in the newest plan is already provisioned. HoBo records no completion when a plan changes nothing.</p>`
			: undefined
	}<section aria-labelledby="overview"><h2 id="overview">Overview</h2><div class="widgets">${widgets}</div></section>${
		notes.length > 0
			? markup`<section aria-labelledby="attention"><h2 id="attention">Details</h2><ul class="list">${notes}</ul></section>`
			: undefined
	}${topologySection(recorded, now)}${planCheck(drift, recorded)}`;
}

export type DeploymentPagesOptions = Readonly<{
	open: (session: ConsoleSession) => Pick<Organizations, "list">;
	history: DeploymentHistory;
	report?: (error: Error) => void;
	now?: () => number;
}>;

export function deploymentPages({
	open,
	history,
	report,
	now = Date.now,
}: DeploymentPagesOptions): readonly ConsolePage[] {
	async function summary(
		project: string,
		organization: ListingOrganization,
		tenant: string,
	): Promise<Markup> {
		try {
			const recorded = await readRecorded(
				history,
				project,
				organization,
				tenant,
			);
			if (recorded === undefined)
				return markup`<strong>Missing</strong> · no deployment recorded for this organization`;
			const { view, recordedAt } = recorded;
			const failed = named(view, "failed");
			return markup`${headline(view)} · ${stamp(recordedAt)}${failed.length > 0 ? markup` · <strong>Failed: ${failed.join(", ")}</strong>` : undefined}${stale(recorded, now()) ? markup` · <strong>Stale</strong>` : undefined}`;
		} catch (error) {
			report?.(error instanceof Error ? error : new Error(String(error)));
			return markup`<strong>Unavailable</strong> · its record could not be read`;
		}
	}

	const row = async (
		project: string,
		organization: ListingOrganization,
		tenant: string,
	) =>
		markup`<li><h3><a href="${deploymentPath(project)}">${project}</a></h3><small>${await summary(project, organization, tenant)}</small></li>`;

	return [
		{
			path: LIST,
			navigation: "Deployments",
			async get({ session }) {
				const held = await open(session).list();
				const groups = held.flatMap((organization) =>
					organization.workspaces
						.filter(({ projects }) => projects.length > 0)
						.map(async ({ name, projects }) => {
							const rows = await Promise.all(
								projects.map((project) =>
									row(project, organization, session.tenant),
								),
							);
							return markup`<section><h2>${organization.name} / ${name}</h2><ul class="list">${rows}</ul></section>`;
						}),
				);
				return {
					title: "Deployments",
					body:
						groups.length > 0
							? markup`${await Promise.all(groups)}`
							: markup`<p>No projects to show. Add a project to a workspace under Organizations to see its deployment here.</p>`,
				};
			},
		},
		{
			path: `${LIST}/:project`,
			async get({ session, param }) {
				const project = param("project");
				const held = await open(session).list();
				const organization = held.find(({ workspaces }) =>
					workspaces.some(({ projects }) => projects.includes(project)),
				);
				if (organization === undefined)
					throw new ConsoleRefusal(404, "There is no such project here.", LIST);
				const recorded = await readRecorded(
					history,
					project,
					organization,
					session.tenant,
				);
				return {
					title: project,
					body: markup`<p><a href="${LIST}">All deployments</a></p>${
						recorded === undefined
							? markup`<p class="alert">Missing: no deployment is recorded for this project in this organization.</p>`
							: deploymentBody(recorded, now())
					}`,
				};
			},
		},
	];
}
