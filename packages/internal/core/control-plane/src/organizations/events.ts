import type { EventEnvelope } from "@hobo/core";
import { isJsonObject, isJsonString } from "@hobo/core/json";
import {
	type ParsedOrganization,
	parseMemberRemoved,
	parseMemberSet,
	parseOrganization,
	parseOrganizationCreated,
	parseOrganizationRenamed,
	parseProjectAssigned,
	parseProjectUnassigned,
	parseWorkspaceCreated,
	parseWorkspaceRemoved,
	parseWorkspaceRenamed,
} from "../_generated/cue/organizations/parse.js";
import type {
	MemberRemoved,
	MemberSet,
	Organization,
	OrganizationCreated,
	OrganizationRenamed,
	ProjectAssigned,
	ProjectUnassigned,
	Workspace,
	WorkspaceCreated,
	WorkspaceRemoved,
	WorkspaceRenamed,
} from "../_generated/cue/organizations/types.js";
import type { PersonalDataPolicy } from "../tenant-lifecycle/index.js";
import { unreadable } from "./errors.js";

export type OrganizationFact =
	| {
			readonly type: "organization.Created";
			readonly data: OrganizationCreated;
	  }
	| {
			readonly type: "organization.Renamed";
			readonly data: OrganizationRenamed;
	  }
	| { readonly type: "organization.MemberSet"; readonly data: MemberSet }
	| {
			readonly type: "organization.MemberRemoved";
			readonly data: MemberRemoved;
	  }
	| {
			readonly type: "organization.WorkspaceCreated";
			readonly data: WorkspaceCreated;
	  }
	| {
			readonly type: "organization.WorkspaceRenamed";
			readonly data: WorkspaceRenamed;
	  }
	| {
			readonly type: "organization.WorkspaceRemoved";
			readonly data: WorkspaceRemoved;
	  }
	| {
			readonly type: "organization.ProjectAssigned";
			readonly data: ProjectAssigned;
	  }
	| {
			readonly type: "organization.ProjectUnassigned";
			readonly data: ProjectUnassigned;
	  };

const STREAMS = "organizations:";

export function organizationStream(tenant: string): string {
	return `${STREAMS}${tenant}`;
}

export const organizationPersonalData: PersonalDataPolicy = ({
	streamId,
	data,
}) => {
	if (!streamId.startsWith(STREAMS) || !isJsonObject(data)) return [];
	const { principal } = data;
	return isJsonString(principal)
		? [{ subject: principal, path: ["principal"] }]
		: [];
};

function invalid(): never {
	throw unreadable();
}

export function parseFact({
	type,
	data,
}: Pick<EventEnvelope, "type" | "data">): OrganizationFact {
	switch (type) {
		case "organization.Created":
			return { type, data: parseOrganizationCreated(data) };
		case "organization.Renamed":
			return { type, data: parseOrganizationRenamed(data) };
		case "organization.MemberSet":
			return { type, data: parseMemberSet(data) };
		case "organization.MemberRemoved":
			return { type, data: parseMemberRemoved(data) };
		case "organization.WorkspaceCreated":
			return { type, data: parseWorkspaceCreated(data) };
		case "organization.WorkspaceRenamed":
			return { type, data: parseWorkspaceRenamed(data) };
		case "organization.WorkspaceRemoved":
			return { type, data: parseWorkspaceRemoved(data) };
		case "organization.ProjectAssigned":
			return { type, data: parseProjectAssigned(data) };
		case "organization.ProjectUnassigned":
			return { type, data: parseProjectUnassigned(data) };
		default:
			return invalid();
	}
}

function withWorkspace(
	organization: Organization,
	id: string,
	change: (workspace: Workspace) => Workspace | undefined,
): Organization {
	if (!organization.workspaces.some((workspace) => workspace.id === id))
		invalid();
	return {
		...organization,
		workspaces: organization.workspaces.flatMap((workspace) =>
			workspace.id === id ? (change(workspace) ?? []) : workspace,
		),
	};
}

function created(
	held: Organization | undefined,
	{ organization, name, owner }: OrganizationCreated,
): Organization {
	if (held !== undefined) invalid();
	return {
		id: organization,
		name,
		members: [{ principal: owner, role: "owner" }],
		workspaces: [],
	};
}

function changed(
	organization: Organization,
	fact: Exclude<OrganizationFact, { type: "organization.Created" }>,
) {
	const { members, workspaces } = organization;
	switch (fact.type) {
		case "organization.Renamed":
			return { ...organization, name: fact.data.name };
		case "organization.MemberSet": {
			const { principal, role } = fact.data;
			const known = members.some((member) => member.principal === principal);
			return {
				...organization,
				members: known
					? members.map((member) =>
							member.principal === principal ? { principal, role } : member,
						)
					: [...members, { principal, role }],
			};
		}
		case "organization.MemberRemoved":
			return {
				...organization,
				members: members.filter(
					({ principal }) => principal !== fact.data.principal,
				),
			};
		case "organization.WorkspaceCreated": {
			const { workspace: id, name } = fact.data;
			if (workspaces.some((workspace) => workspace.id === id)) invalid();
			return {
				...organization,
				workspaces: [...workspaces, { id, name, projects: [] }],
			};
		}
		case "organization.WorkspaceRenamed":
			return withWorkspace(organization, fact.data.workspace, (workspace) => ({
				...workspace,
				name: fact.data.name,
			}));
		case "organization.WorkspaceRemoved":
			return withWorkspace(organization, fact.data.workspace, () => undefined);
		case "organization.ProjectAssigned":
			return withWorkspace(organization, fact.data.workspace, (workspace) => ({
				...workspace,
				projects: [...workspace.projects, fact.data.project],
			}));
		case "organization.ProjectUnassigned":
			return withWorkspace(organization, fact.data.workspace, (workspace) => ({
				...workspace,
				projects: workspace.projects.filter(
					(project) => project !== fact.data.project,
				),
			}));
	}
}

export function applyFact(
	organizations: Map<string, ParsedOrganization>,
	fact: OrganizationFact,
): ParsedOrganization {
	const id = fact.data.organization;
	const held = organizations.get(id);
	const next = parseOrganization(
		fact.type === "organization.Created"
			? created(held, fact.data)
			: changed(held ?? invalid(), fact),
	);
	organizations.set(id, next);
	return next;
}
