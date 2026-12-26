import {
	type Organization,
	OrganizationError,
	type OrganizationErrorCode,
	type OrganizationPermission,
	type Organizations,
	organizationPermits,
	type Workspace,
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
import { widget } from "./widget.js";

export const LIST = "/console/organizations";

const REFUSALS = {
	"not-found": [404, "There is no such organization or workspace here."],
	forbidden: [
		403,
		"Your role does not allow this change. Ask an owner of the organization.",
	],
	"name-taken": [409, "That name is already in use. Choose another one."],
	"last-owner": [409, "An organization needs at least one owner."],
	"workspace-in-use": [
		409,
		"This workspace still has projects. Remove them from it first.",
	],
	"project-unavailable": [
		409,
		"That project cannot be added. Check its ID, that you own it, and that no other workspace has it.",
	],
	"person-erased": [
		409,
		"That person's data was erased, so they cannot be a member.",
	],
	busy: [
		503,
		"Too many changes arrived at once and yours was not saved. Try again.",
	],
} as const satisfies Record<
	Exclude<OrganizationErrorCode, "journal-invalid">,
	readonly [ConsoleRefusal["status"], string]
>;

export async function answered<T>(
	work: Promise<T>,
	back: ConsolePath,
): Promise<T> {
	try {
		return await work;
	} catch (error) {
		if (error instanceof CueConstraintError)
			throw new ConsoleRefusal(
				400,
				"That value is not valid. A name has 1 to 80 characters, with no space at either end. A project ID uses letters, digits, dots, colons, hyphens and underscores.",
				back,
			);
		if (
			error instanceof OrganizationError &&
			error.code !== "journal-invalid"
		) {
			const [status, message] = REFUSALS[error.code];
			throw new ConsoleRefusal(status, message, back);
		}
		throw error;
	}
}

export const organizationPath = (id: string): ConsolePath =>
	`${LIST}/${encodeURIComponent(id)}`;
const workspacePath = (organization: string, id: string): ConsolePath =>
	`${organizationPath(organization)}/workspaces/${encodeURIComponent(id)}`;

const counted = (count: number, one: string, many: string) =>
	`${count} ${count === 1 ? one : many}`;

const nameFields = (label: string, action: string, value?: string) =>
	markup`<label>${label}<input name="name" value="${value}" required maxlength="80" autocomplete="off"></label><button>${action}</button>`;

function workspaceOf(organization: Organization, id: string): Workspace {
	const workspace = organization.workspaces.find((entry) => entry.id === id);
	if (workspace === undefined)
		throw new ConsoleRefusal(
			...REFUSALS["not-found"],
			organizationPath(organization.id),
		);
	return workspace;
}

const permits = (
	organization: Organization,
	{ session }: ConsoleRequest,
	permission: OrganizationPermission,
) => organizationPermits(organization, session.principal, permission);

function overview({ members, workspaces }: Organization): Markup {
	const observedAtMs = Date.now();
	const counts = [
		["workspaces", "Workspaces", workspaces.length],
		[
			"projects",
			"Projects",
			workspaces.reduce((sum, { projects }) => sum + projects.length, 0),
		],
		["members", "Members", members.length],
	] as const;
	return markup`<section aria-labelledby="overview"><h2 id="overview">Overview</h2><div class="widgets">${counts.map(
		([id, title, value]) =>
			widget(
				{ id, title, kind: "count", source: "organizations" },
				{ observedAtMs, value },
			),
	)}</div></section>`;
}

function organizationBody(
	organization: Organization,
	request: ConsoleRequest,
): Markup {
	const { id, name, members, workspaces } = organization;
	const path = organizationPath(id);
	const rows = workspaces.map(
		(workspace) =>
			markup`<li><h3><a href="${workspacePath(id, workspace.id)}">${workspace.name}</a></h3><small>${counted(workspace.projects.length, "project", "projects")}</small></li>`,
	);
	const people = members.map(
		({ principal, role }) =>
			markup`<li>${principal}${principal === request.session.principal ? " (you)" : undefined} <small>${role}</small></li>`,
	);
	const list =
		rows.length > 0
			? markup`<ul class="list">${rows}</ul>`
			: markup`<p>No workspaces yet. A workspace groups the projects of one team or purpose.</p>`;
	const create = permits(organization, request, "configure")
		? request.form(
				`${path}/workspaces`,
				nameFields("New workspace name", "Create workspace"),
				"row",
			)
		: undefined;
	const administers = permits(organization, request, "administer");
	const manage = administers ? "Manage members" : "See members";
	const rename = administers
		? markup`<section aria-labelledby="settings"><h2 id="settings">Settings</h2>${request.form(`${path}/rename`, nameFields("Organization name", "Rename organization", name), "row")}</section>`
		: undefined;
	return markup`<p><a href="${LIST}">All organizations</a></p>${overview(organization)}<section aria-labelledby="workspaces"><h2 id="workspaces">Workspaces</h2>${list}${create}</section><section aria-labelledby="members"><h2 id="members">Members</h2><ul class="list">${people}</ul><p><a href="${path}/members">${manage}</a></p></section>${rename}`;
}

function workspaceBody(
	organization: Organization,
	{ id, name, projects }: Workspace,
	request: ConsoleRequest,
): Markup {
	const path = workspacePath(organization.id, id);
	const configures = permits(organization, request, "configure");
	const rows = projects.map((project) => {
		const remove = configures
			? request.form(
					`${path}/projects/remove`,
					markup`<input type="hidden" name="project" value="${project}"><button aria-label="${`Remove ${project} from this workspace`}">Remove</button>`,
				)
			: undefined;
		return markup`<li class="row"><span>${project}</span>${remove}</li>`;
	});
	const list =
		rows.length > 0
			? markup`<ul class="list">${rows}</ul>`
			: markup`<p>No projects in this workspace yet.</p>`;
	const add = configures
		? request.form(
				`${path}/projects`,
				markup`<label>Project ID<input name="project" required maxlength="96" autocomplete="off" spellcheck="false"></label><button>Add project</button>`,
				"row",
			)
		: undefined;
	const removal =
		projects.length > 0
			? markup`<p>Remove its projects before you remove this workspace.</p>`
			: request.form(
					`${path}/remove`,
					markup`<p><button class="danger">Remove workspace</button></p>`,
				);
	const settings = configures
		? markup`<section aria-labelledby="settings"><h2 id="settings">Settings</h2>${request.form(`${path}/rename`, nameFields("Workspace name", "Rename workspace", name), "row")}${removal}</section>`
		: undefined;
	return markup`<p><a href="${organizationPath(organization.id)}">${organization.name}</a></p><section aria-labelledby="projects"><h2 id="projects">Projects</h2>${list}${add}</section>${settings}`;
}

export function ownOrganizationPages(
	open: (session: ConsoleSession) => Organizations,
): readonly ConsolePage[] {
	const changing = (
		path: ConsolePath,
		page: (request: ConsoleRequest) => ConsolePath,
		change: (
			organizations: Organizations,
			request: ConsoleRequest,
			form: URLSearchParams,
		) => Promise<ConsolePath>,
	): ConsolePage => ({
		path,
		post: async (request, form) => ({
			redirect: await answered(
				change(open(request.session), request, form),
				page(request),
			),
		}),
	});
	const organizationPage = ({ param }: ConsoleRequest) =>
		organizationPath(param("organization"));
	const workspacePage = ({ param }: ConsoleRequest) =>
		workspacePath(param("organization"), param("workspace"));
	const one: ConsolePath = `${LIST}/:organization`;
	const workspace: ConsolePath = `${one}/workspaces/:workspace`;

	return [
		{
			path: LIST,
			navigation: "Organizations",
			async get(request) {
				const { session, form } = request;
				const held = await open(session).list();
				const rows = held.map(({ id, name, workspaces, members }) => {
					const role = members.find(
						({ principal }) => principal === session.principal,
					)?.role;
					return markup`<li><h2><a href="${organizationPath(id)}">${name}</a></h2><small>${counted(workspaces.length, "workspace", "workspaces")} · your role: ${role}</small></li>`;
				});
				const list =
					rows.length > 0
						? markup`<ul class="list">${rows}</ul>`
						: markup`<p>You belong to no organization yet. Create one, or ask an owner for an invitation code.</p>`;
				return {
					title: "Organizations",
					body: markup`${list}<p><a href="${`${LIST}/join`}">Join with an invitation code</a></p><section aria-labelledby="create"><h2 id="create">Create an organization</h2>${form(LIST, nameFields("Organization name", "Create organization"), "row")}</section>`,
				};
			},
			post: async ({ session }, form) => ({
				redirect: organizationPath(
					(await answered(open(session).create(form.get("name") ?? ""), LIST))
						.id,
				),
			}),
		},
		{
			path: one,
			async get(request) {
				const organization = await answered(
					open(request.session).get(request.param("organization")),
					LIST,
				);
				return {
					title: organization.name,
					body: organizationBody(organization, request),
				};
			},
		},
		changing(`${one}/rename`, organizationPage, async (held, request, form) => {
			await held.rename(request.param("organization"), form.get("name") ?? "");
			return organizationPage(request);
		}),
		changing(
			`${one}/workspaces`,
			organizationPage,
			async (held, request, form) => {
				await held.createWorkspace(
					request.param("organization"),
					form.get("name") ?? "",
				);
				return organizationPage(request);
			},
		),
		{
			path: workspace,
			async get(request) {
				const organization = await answered(
					open(request.session).get(request.param("organization")),
					LIST,
				);
				const shown = workspaceOf(organization, request.param("workspace"));
				return {
					title: shown.name,
					body: workspaceBody(organization, shown, request),
				};
			},
		},
		changing(
			`${workspace}/rename`,
			workspacePage,
			async (held, request, form) => {
				await held.renameWorkspace(
					request.param("organization"),
					request.param("workspace"),
					form.get("name") ?? "",
				);
				return workspacePage(request);
			},
		),
		changing(`${workspace}/remove`, workspacePage, async (held, request) => {
			await held.removeWorkspace(
				request.param("organization"),
				request.param("workspace"),
			);
			return organizationPage(request);
		}),
		changing(
			`${workspace}/projects`,
			workspacePage,
			async (held, request, form) => {
				await held.assignProject(
					request.param("organization"),
					request.param("workspace"),
					form.get("project") ?? "",
				);
				return workspacePage(request);
			},
		),
		changing(
			`${workspace}/projects/remove`,
			workspacePage,
			async (held, request, form) => {
				await held.unassignProject(
					request.param("organization"),
					request.param("workspace"),
					form.get("project") ?? "",
				);
				return workspacePage(request);
			},
		),
	];
}
