import { createHash } from "node:crypto";
import {
	type ParsedRecoveryEvidence,
	parseRecoveryEvidence,
} from "@hobo/control-plane";
import {
	type Organization,
	type Organizations,
	organizationPermits,
} from "@hobo/control-plane/organizations";
import {
	type Project,
	type ProjectDeletion,
	ProjectError,
	type ProjectErrorCode,
	type ProjectInventory,
	type Projects,
} from "@hobo/control-plane/projects";
import { CueConstraintError } from "@hobo/core/cue";
import {
	type ConsolePage,
	type ConsolePath,
	ConsoleRefusal,
	type ConsoleRequest,
	type ConsoleView,
} from "../console.js";
import type { ConsoleSession } from "../console-session.js";
import { type Markup, markup } from "../markup.js";
import { answered } from "./organizations.js";

const LIST = "/console/projects";

export type ProjectPageSources = Readonly<{
	organizations(session: ConsoleSession): Organizations;
	projects(session: ConsoleSession): Projects;
}>;

const REFUSALS = {
	"not-found": [404, "There is no such project here."],
	"project-exists": [
		409,
		"This organization already has a project with that ID. Choose another one.",
	],
	"project-archived": [
		409,
		"This project is archived. Restore it before you change its settings.",
	],
	"deletion-protected": [
		409,
		"Deletion protection is on. Turn it off in the project's settings first.",
	],
	"deletion-running": [409, "This project is being deleted."],
	"other-holder": [
		403,
		"Another account holds this deployment, so only that account can do this.",
	],
	"deployment-unreachable": [
		503,
		"The provider that runs this project cannot be reached now, so its resources are unknown. Try again later.",
	],
	busy: [
		503,
		"Too many changes arrived at once and yours was not saved. Try again.",
	],
} as const satisfies Record<
	Exclude<ProjectErrorCode, "journal-invalid">,
	readonly [ConsoleRefusal["status"], string]
>;

function settled<T>(work: Promise<T>, back: ConsolePath): Promise<T> {
	return answered(
		work.catch((error: Error) => {
			if (error instanceof ProjectError && error.code !== "journal-invalid") {
				const [status, message] = REFUSALS[error.code];
				throw new ConsoleRefusal(status, message, back);
			}
			if (error instanceof CueConstraintError)
				throw new ConsoleRefusal(
					400,
					"That value is not valid. A name has 1 to 96 characters, with no space at either end. A description has at most 280 characters on one line. A project ID uses letters, digits, dots, colons, hyphens and underscores.",
					back,
				);
			throw error;
		}),
		back,
	);
}

const projectPath = (organization: string, id: string): ConsolePath =>
	`${LIST}/${encodeURIComponent(organization)}/${encodeURIComponent(id)}`;

function moment(at: string): Markup {
	return markup`<time datetime="${at}">${at.slice(0, 16).replace("T", " ")} UTC</time>`;
}

const names = (entries: readonly string[]) => entries.join(", ");

const DELETION = {
	pending: "Deleting",
	interrupted: "Deletion stopped midway",
	failed: "Deletion failed",
	deleted: "Deleted",
} as const satisfies Record<ProjectDeletion["status"], string>;

function stateOf({ archived, deletion }: Project): string {
	if (deletion) return DELETION[deletion.status];
	return archived ? "Archived" : "Active";
}

function groupOf({ archived, deletion }: Project) {
	if (deletion?.status === "deleted") return "deleted";
	if (deletion) return "deleting";
	return archived ? "archived" : "active";
}

function row(organization: Organization, project: Project): Markup {
	const place = [organization.name, project.workspace?.name]
		.filter((part) => part !== undefined)
		.join(" / ");
	return markup`<li><h3><a href="${projectPath(organization.id, project.id)}">${project.name}</a></h3><small>${project.id} · ${place} · ${stateOf(project)}</small></li>`;
}

function deletionBody(deletion: ProjectDeletion): Markup {
	const destroyed =
		deletion.destroyed.length > 0
			? markup`<p>Resources deleted: ${names(deletion.destroyed)}.</p>`
			: undefined;
	switch (deletion.status) {
		case "pending":
			return markup`<p role="status">HoBo is deleting this project's resources. It started ${moment(deletion.at)}. This page does not update by itself.</p>${destroyed}`;
		case "interrupted":
			return markup`<p class="alert">The console stopped before this deletion finished. The last step was recorded ${moment(deletion.at)}. Continue it to finish.</p>${destroyed}`;
		case "failed":
			return markup`<p class="alert">The deletion stopped ${moment(deletion.at)}: ${deletion.reason}</p>${
				deletion.remaining.length > 0
					? markup`<p>Resources that remain: ${names(deletion.remaining)}.</p>`
					: undefined
			}${
				deletion.missingEvidence.length > 0
					? markup`<p>Say how to recover the data of: ${names(deletion.missingEvidence)}.</p>`
					: undefined
			}${destroyed}`;
		case "deleted":
			return markup`<p role="status">Deleted ${moment(deletion.at)}.</p>${destroyed ?? markup`<p>No deployed resource was recorded for it.</p>`}`;
	}
}

const holdingData = (project: Project, { resources }: ProjectInventory) => [
	...new Set([
		...resources.filter(({ holdsData }) => holdsData).map(({ name }) => name),
		...(project.deletion?.status === "failed"
			? project.deletion.missingEvidence
			: []),
	]),
];

const fingerprint = (
	shown: readonly (string | boolean | readonly string[])[],
) => createHash("sha256").update(JSON.stringify(shown)).digest("base64url");

const shownSettings = ({ name, description, protected: held }: Project) =>
	fingerprint([name, description, held]);

const shownDeletion = (project: Project, inventory: ProjectInventory) =>
	fingerprint([
		inventory.standing,
		inventory.resources.map(({ name }) => name).sort(),
		holdingData(project, inventory).sort(),
	]);

const shownField = (shown: string) =>
	markup`<input type="hidden" name="shown" value="${shown}">`;

function protectionBody({ archived, workspace }: Project): Markup {
	const step =
		workspace === undefined
			? "Add this project to a workspace on its organization's page, then turn protection off in the settings."
			: archived
				? "Restore this project, then turn protection off in the settings."
				: "Turn it off in the settings first.";
	return markup`<p>Deletion protection is on. ${step}</p>`;
}

function inventoryBody(
	id: string,
	{ standing, resources }: ProjectInventory,
): Markup {
	if (standing === "other-holder")
		return markup`<p>Another account holds this deployment, so its resources are not shown.</p>`;
	if (standing === "none")
		return markup`<p class="alert">No deployment is recorded under the ID ${id}. If this project is deployed under another ID, or runs on somebody's own computer, deleting it here leaves that copy running.</p>`;
	if (resources.length === 0)
		return markup`<p>No deployed resource is recorded here. A copy that runs on somebody's own computer is not listed.</p>`;
	return markup`<ul class="list">${resources.map(
		({ name, kind, provider, holdsData }) =>
			markup`<li>${name} <small>${[kind ?? "unknown kind", provider, holdsData ? "holds data" : undefined].filter((part) => part !== undefined).join(" · ")}</small></li>`,
	)}</ul>`;
}

function evidenceFields(resource: string): Markup {
	return markup`<div class="row" role="group" aria-label="${`Recovery of ${resource}`}"><label>Recovery of ${resource}<select name="${`kind:${resource}`}"><option value="backup">Backup</option><option value="rollback">Rollback point</option><option value="waiver">No recovery needed</option></select></label><label>Reference or reason for ${resource}<input name="${`detail:${resource}`}" required maxlength="500" autocomplete="off" spellcheck="false"></label></div>`;
}

function evidenceIn(
	form: URLSearchParams,
	back: ConsolePath,
): ParsedRecoveryEvidence[] {
	return [...form.keys()]
		.filter((key) => key.startsWith("detail:"))
		.flatMap((key) => {
			const resourceId = key.slice("detail:".length);
			const detail = (form.get(key) ?? "").trim();
			if (detail === "")
				throw new ConsoleRefusal(
					400,
					`Say how to recover ${resourceId}, or why it needs no recovery. Nothing was deleted.`,
					back,
				);
			try {
				return [
					parseRecoveryEvidence({
						resourceId,
						statement: `${form.get(`kind:${resourceId}`) ?? ""}:${detail}`,
					}),
				];
			} catch (error) {
				if (!(error instanceof CueConstraintError)) throw error;
				throw new ConsoleRefusal(
					400,
					`The recovery statement for ${resourceId} is not valid. A backup or rollback reference has no spaces and no @, ? or #. A reason is one line.`,
					back,
				);
			}
		});
}

export function projectPages({
	organizations,
	projects,
}: ProjectPageSources): readonly ConsolePage[] {
	const one: ConsolePath = `${LIST}/:organization/:project`;
	const subject = ({ param }: ConsoleRequest) =>
		[param("organization"), param("project")] as const;
	const pageOf = (request: ConsoleRequest) => projectPath(...subject(request));

	async function load(request: ConsoleRequest) {
		const [organizationId, id] = subject(request);
		const [organization, project] = await settled(
			Promise.all([
				organizations(request.session).get(organizationId),
				projects(request.session).get(organizationId, id),
			]),
			LIST,
		);
		const permits = (permission: "configure" | "administer") =>
			organizationPermits(organization, request.session.principal, permission);
		return { organization, project, permits };
	}

	const changing = (
		action: string,
		change: (
			held: Projects,
			subject: readonly [string, string],
		) => Promise<void>,
	): ConsolePage => ({
		path: `${one}/${action}`,
		post: async (request) => {
			const back = pageOf(request);
			await settled(change(projects(request.session), subject(request)), back);
			return { redirect: back };
		},
	});

	async function list(request: ConsoleRequest): Promise<ConsoleView> {
		const { session } = request;
		const held = await organizations(session).list();
		const rows = (
			await Promise.all(
				held.map(async (organization) =>
					(
						await projects(session).list(organization.id)
					).map((project) => ({
						group: groupOf(project),
						item: row(organization, project),
					})),
				),
			)
		).flat();
		const section = (group: string, title: string, empty?: string) => {
			const items = rows.filter((entry) => entry.group === group);
			if (items.length === 0 && empty === undefined) return undefined;
			return markup`<section aria-labelledby="${group}"><h2 id="${group}">${title}</h2>${
				items.length > 0
					? markup`<ul class="list">${items.map(({ item }) => item)}</ul>`
					: markup`<p>${empty}</p>`
			}</section>`;
		};
		const places = held
			.filter((organization) =>
				organizationPermits(organization, session.principal, "configure"),
			)
			.flatMap(({ id, name, workspaces }) =>
				workspaces.map(
					(workspace) =>
						markup`<option value="${`${id}/${workspace.id}`}">${name} / ${workspace.name}</option>`,
				),
			);
		const create =
			places.length > 0
				? markup`<section aria-labelledby="create"><h2 id="create">Create a project</h2><p>The ID must match the deployment ID. <code>hobo up</code> uses the name of the project's folder in lowercase, with a hyphen in place of every other character than a letter or digit.</p>${request.form(LIST, markup`<label>Project name<input name="name" required maxlength="96" autocomplete="off"></label><label>Project ID<input name="project" required maxlength="96" autocomplete="off" spellcheck="false"></label><label>Workspace<select name="workspace">${places}</select></label><button>Create project</button>`, "row")}</section>`
				: markup`<p>To create a project, you need a workspace in an organization where you are an owner or operator.</p>`;
		return {
			title: "Projects",
			body: markup`${section("active", "Active", "No active projects.")}${section("deleting", "Unfinished deletions")}${section("archived", "Archived")}${section("deleted", "Deleted")}${create}`,
		};
	}

	async function detail(request: ConsoleRequest): Promise<ConsoleView> {
		const { organization, project, permits } = await load(request);
		const path = projectPath(organization.id, project.id);
		const { deletion, workspace, archived } = project;
		const usable = workspace !== undefined && deletion?.status !== "pending";
		const status = markup`<section aria-labelledby="status"><h2 id="status">${stateOf(project)}</h2>${deletion ? deletionBody(deletion) : undefined}${
			archived
				? markup`<p>Archiving hides a project from the active list. It does not stop its deployment.</p>`
				: undefined
		}${deletion?.status === "pending" ? markup`<p><a href="${path}">Check again</a></p>` : undefined}</section>`;
		const about = markup`<p class="mute">${project.id} · ${organization.name}${workspace ? ` / ${workspace.name}` : ""}</p>${project.description ? markup`<p>${project.description}</p>` : undefined}`;
		const settings =
			usable && !archived && permits("configure")
				? markup`<section aria-labelledby="settings"><h2 id="settings">Settings</h2>${request.form(
						`${path}/settings`,
						markup`${shownField(shownSettings(project))}<label>Project name<input name="name" value="${project.name}" required maxlength="96" autocomplete="off"></label><label>Description<input name="description" value="${project.description}" maxlength="280" autocomplete="off"></label><label>Deletion protection<select name="protected">${
							project.protected
								? markup`<option value="off">Off</option><option value="on" selected>On</option>`
								: markup`<option value="off" selected>Off</option><option value="on">On</option>`
						}</select></label><button>Save settings</button>`,
						"row",
					)}</section>`
				: undefined;
		const archive =
			usable && permits("configure")
				? markup`<section aria-labelledby="archive"><h2 id="archive">${archived ? "Restore" : "Archive"}</h2><p>${archived ? "Move this project back to the active list." : "Hide this project from the active list. Its deployment keeps running and keeps its cost."}</p>${request.form(`${path}/${archived ? "restore" : "archive"}`, markup`<button>${archived ? "Restore project" : "Archive project"}</button>`)}</section>`
				: undefined;
		const removable =
			permits("administer") &&
			deletion?.status !== "pending" &&
			deletion?.status !== "deleted";
		const verb = deletion ? "Continue deletion" : "Delete project";
		const removal = removable
			? markup`<section aria-labelledby="removal"><h2 id="removal">Delete</h2>${
					project.protected
						? protectionBody(project)
						: markup`<p>Review what this deletes before you confirm.</p><p><a href="${`${path}/delete`}">${verb}</a></p>`
				}</section>`
			: undefined;
		return {
			title: project.name,
			body: markup`<p><a href="${LIST}">All projects</a></p>${about}${status}${settings}${archive}${removal}`,
		};
	}

	async function review(request: ConsoleRequest) {
		const { organization, project, permits } = await load(request);
		const path = projectPath(organization.id, project.id);
		if (!permits("administer"))
			throw new ConsoleRefusal(
				403,
				"Only an owner of the organization can delete a project.",
				path,
			);
		if (project.protected)
			throw new ConsoleRefusal(...REFUSALS["deletion-protected"], path);
		if (
			project.deletion?.status === "pending" ||
			project.deletion?.status === "deleted"
		)
			throw new ConsoleRefusal(
				409,
				"There is nothing to confirm. The project's page shows its deletion.",
				path,
			);
		const inventory = await settled(
			projects(request.session).inspect(organization.id, project.id),
			path,
		);
		return { project, path, inventory };
	}

	async function confirmation(request: ConsoleRequest): Promise<ConsoleView> {
		const { project, path, inventory } = await review(request);
		const evidence = holdingData(project, inventory);
		const form =
			inventory.standing === "other-holder"
				? markup`<p class="alert">${REFUSALS["other-holder"][1]}</p>`
				: request.form(
						`${path}/delete`,
						markup`${shownField(shownDeletion(project, inventory))}${
							evidence.length > 0
								? markup`<section aria-labelledby="recovery"><h2 id="recovery">Recovery</h2><p>These resources hold data. Say how each can be recovered, or why it need not be. HoBo records the statement and does not check it.</p>${evidence.map(evidenceFields)}</section>`
								: undefined
						}<section aria-labelledby="confirm"><h2 id="confirm">Confirm</h2><p>This cannot be undone.</p><label>Type ${project.id} to confirm<input name="confirm" required maxlength="96" autocomplete="off" spellcheck="false"></label><p><button class="danger">Delete project</button></p></section>`,
					);
		return {
			title: `Delete ${project.name}`,
			body: markup`<p><a href="${path}">Keep this project</a></p><section aria-labelledby="resources"><h2 id="resources">Resources to delete</h2>${inventoryBody(project.id, inventory)}</section>${form}`,
		};
	}

	return [
		{
			path: LIST,
			navigation: "Projects",
			get: list,
			async post({ session }, form) {
				const [organization = "", workspace = ""] = (
					form.get("workspace") ?? ""
				).split("/");
				const id = form.get("project") ?? "";
				await settled(
					projects(session).create(
						organization,
						workspace,
						id,
						form.get("name") ?? "",
					),
					LIST,
				);
				return { redirect: projectPath(organization, id) };
			},
		},
		{ path: one, get: detail },
		{
			path: `${one}/settings`,
			async post(request, form) {
				const { project, permits } = await load(request);
				const back = pageOf(request);
				if (
					permits("configure") &&
					form.get("shown") !== shownSettings(project)
				)
					throw new ConsoleRefusal(
						409,
						"Somebody changed these settings after you opened the page, so yours were not saved. Check the current settings and try again.",
						back,
					);
				await settled(
					projects(request.session).configure(...subject(request), {
						name: form.get("name") ?? "",
						description: form.get("description") ?? "",
						protected: form.get("protected") !== "off",
					}),
					back,
				);
				return { redirect: back };
			},
		},
		changing("archive", (held, target) => held.archive(...target)),
		changing("restore", (held, target) => held.restore(...target)),
		{
			path: `${one}/delete`,
			get: confirmation,
			async post(request, form) {
				const [organization, id] = subject(request);
				const path = pageOf(request);
				const back: ConsolePath = `${path}/delete`;
				if (form.get("confirm") !== id)
					throw new ConsoleRefusal(
						400,
						"The project ID you typed does not match, so nothing was deleted.",
						back,
					);
				const evidence = evidenceIn(form, back);
				const { project, inventory } = await review(request);
				if (form.get("shown") !== shownDeletion(project, inventory))
					throw new ConsoleRefusal(
						409,
						"This project's resources changed after you opened the page, so nothing was deleted. Review them again.",
						back,
					);
				await settled(
					projects(request.session).remove(organization, id, evidence),
					path,
				);
				return { redirect: path };
			},
		},
	];
}
