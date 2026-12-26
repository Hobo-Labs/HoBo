import {
	type AuditActor,
	type AuditEvent,
	type AuditTrail,
	parseAuditQuery,
} from "@hobo/control-plane/audit";
import {
	type Organization,
	OrganizationError,
	type Organizations,
	organizationPermits,
} from "@hobo/control-plane/organizations";
import { CueConstraintError } from "@hobo/core/cue";
import {
	type ConsolePage,
	type ConsolePath,
	ConsoleRefusal,
	type ConsoleRequest,
} from "../console.js";
import type { ConsoleSession } from "../console-session.js";
import { type Markup, markup } from "../markup.js";

const AUDIT = "/console/audit";
const TEXT_FILTERS = [
	["actor", "Who"],
	["resource", "Resource or project"],
	["action", "Action"],
] as const;
const TIME_FILTERS = [
	["from", "From (UTC)"],
	["until", "Until (UTC)"],
] as const;
const FILTERS = [...TEXT_FILTERS, ...TIME_FILTERS].map(([name]) => name);

const KINDS = {
	organization: "Organization",
	workspace: "Workspace",
	project: "Project",
	member: "Member",
	resource: "Resource",
} as const satisfies Record<AuditEvent["resource"]["kind"], string>;

export type ConsoleAudit = Readonly<{
	organizations: Pick<Organizations, "list">;
	trail: AuditTrail;
}>;

function auditPath(
	query: URLSearchParams,
	changes: Readonly<Record<string, string>> = {},
): ConsolePath {
	const kept = new URLSearchParams();
	for (const name of ["organization", ...FILTERS, "credentials"]) {
		const value = query.get(name)?.trim();
		if (value) kept.set(name, value);
	}
	for (const [name, value] of Object.entries(changes)) kept.set(name, value);
	return `${AUDIT}?${kept}`;
}

function searchOf(query: URLSearchParams) {
	const given = [...FILTERS, "before"].flatMap((name) => {
		const value = query.get(name)?.trim();
		return value ? [[name, value]] : [];
	});
	return parseAuditQuery({
		...Object.fromEntries(given),
		...(query.get("credentials") === "true" && { credentials: true }),
	});
}

async function answered<T>(work: () => Promise<T>): Promise<T> {
	try {
		return await work();
	} catch (error) {
		if (error instanceof CueConstraintError)
			throw new ConsoleRefusal(
				400,
				"That search is not valid. Use at most 200 characters in a field, and a full date and time.",
				AUDIT,
			);
		if (error instanceof OrganizationError && error.code === "not-found")
			throw new ConsoleRefusal(
				404,
				"There is no such organization here.",
				AUDIT,
			);
		if (error instanceof OrganizationError && error.code === "forbidden")
			throw new ConsoleRefusal(
				403,
				"Only an owner of the organization can read its audit trail.",
				AUDIT,
			);
		throw error;
	}
}

const person = ({ kind, id }: AuditActor) =>
	markup`${id}${kind === "user" ? undefined : ` (${kind})`}`;

function eventRow(event: AuditEvent): Markup {
	const { at, action, actor, onBehalfOf, resource, project, role } = event;
	const facts = [
		markup`<dt>Who</dt><dd>${person(actor)}${onBehalfOf && markup` for ${person(onBehalfOf)}`}</dd>`,
		markup`<dt>${KINDS[resource.kind]}</dt><dd>${resource.id}</dd>`,
		...(project !== undefined && resource.kind !== "project"
			? [markup`<dt>Project</dt><dd>${project}</dd>`]
			: []),
		...(role === undefined ? [] : [markup`<dt>Role</dt><dd>${role}</dd>`]),
	];
	return markup`<li><h3>${action}</h3><time datetime="${at}">${at.slice(0, 19).replace("T", " ")} UTC</time><dl class="facts">${facts.map((fact) => markup`<div>${fact}</div>`)}</dl></li>`;
}

function searchForm(
	query: URLSearchParams,
	owned: readonly Organization[],
	selected: string,
): Markup {
	const option = (value: string, label: string, current: boolean) =>
		current
			? markup`<option value="${value}" selected>${label}</option>`
			: markup`<option value="${value}">${label}</option>`;
	const organization =
		owned.length > 1
			? markup`<label>Organization<select name="organization">${owned.map(({ id, name }) => option(id, name, id === selected))}</select></label>`
			: markup`<input type="hidden" name="organization" value="${selected}">`;
	const texts = TEXT_FILTERS.map(
		([name, label]) =>
			markup`<label>${label}<input name="${name}" value="${query.get(name) ?? ""}" maxlength="200" autocomplete="off" spellcheck="false"></label>`,
	);
	const times = TIME_FILTERS.map(
		([name, label]) =>
			markup`<label>${label}<input type="datetime-local" name="${name}" value="${query.get(name) ?? ""}"></label>`,
	);
	const credentials = query.get("credentials") === "true";
	return markup`<form method="get" action="${AUDIT}" role="search" class="row">${organization}${texts}${times}<label>Events<select name="credentials">${option("", "All events", !credentials)}${option("true", "Credential use only", credentials)}</select></label><button class="primary">Search</button></form>`;
}

async function auditView(
	{ session, query }: ConsoleRequest,
	{ organizations, trail }: ConsoleAudit,
) {
	const owned = (await organizations.list()).filter((held) =>
		organizationPermits(held, session.principal, "administer"),
	);
	const selected = query.get("organization") || owned[0]?.id;
	if (selected === undefined)
		return {
			title: "Audit",
			body: markup`<p>You own no organization. Only an owner can read its audit trail.</p>`,
		};
	const { events, older } = await answered(() =>
		trail.search(selected, searchOf(query)),
	);
	const name = owned.find(({ id }) => id === selected)?.name;
	const links = [
		...(query.get("before")
			? [markup`<a href="${auditPath(query)}">Newest events</a>`]
			: []),
		...(older === undefined
			? []
			: [
					markup`<a href="${auditPath(query, { organization: selected, before: older })}">Older events</a>`,
				]),
	];
	const list =
		events.length > 0
			? markup`<ul class="list">${events.map(eventRow)}</ul>`
			: markup`<p>No events match this search.</p>`;
	const pages =
		links.length > 0
			? markup`<nav aria-label="Pages"><p class="row">${links}</p></nav>`
			: undefined;
	return {
		title: "Audit",
		body: markup`<p>What happened in ${name} and its projects, newest first.</p>${searchForm(query, owned, selected)}<section aria-labelledby="events"><h2 id="events">Events</h2>${list}${pages}</section>`,
	};
}

export const auditPages = (
	open: (session: ConsoleSession) => ConsoleAudit,
): readonly ConsolePage[] => [
	{
		path: AUDIT,
		navigation: "Audit",
		get: (request) => auditView(request, open(request.session)),
	},
];
