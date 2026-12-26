import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { DurableEventStore } from "@hobo/core";
import { CueConstraintError } from "@hobo/core/cue";
import { isOptimisticConflict } from "@hobo/core/eventstore";
import {
	type ParsedOrganization,
	parsePrincipal,
} from "../_generated/cue/organizations/parse.js";
import type {
	Invitation,
	InvitedRole,
	Role,
	Workspace,
} from "../_generated/cue/organizations/types.js";
import { type OrganizationPermission, organizationPermits } from "./access.js";
import { MembershipError, OrganizationError, unreadable } from "./errors.js";
import {
	applyFact,
	type OrganizationFact,
	organizationStream,
	parseFact,
} from "./events.js";
import {
	hasOtherOwner,
	INVITATION_LIFETIME_MS,
	invitationDigest,
	isErased,
	pendingInvitations,
} from "./members.js";

export interface OrganizationMember {
	readonly tenant: string;
	readonly principal: string;
}

export interface OrganizationsOptions {
	readonly store: Pick<DurableEventStore, "append" | "read">;
	readonly member: OrganizationMember;
	readonly newId: () => string;
	readonly mayAssignProject: (project: string) => Promise<boolean>;
	readonly now?: () => number;
}

export interface IssuedInvitation {
	readonly invitation: Invitation;
	readonly code: string;
}

export interface Organizations {
	list(): Promise<readonly ParsedOrganization[]>;
	get(
		organization: string,
		permission?: OrganizationPermission,
	): Promise<ParsedOrganization>;
	create(name: string): Promise<ParsedOrganization>;
	rename(organization: string, name: string): Promise<ParsedOrganization>;
	setMember(
		organization: string,
		principal: string,
		role: Role,
	): Promise<ParsedOrganization>;
	changeRole(
		organization: string,
		principal: string,
		role: Role,
	): Promise<ParsedOrganization>;
	removeMember(
		organization: string,
		principal: string,
	): Promise<ParsedOrganization>;
	invite(organization: string, role: InvitedRole): Promise<IssuedInvitation>;
	cancelInvitation(
		organization: string,
		invitation: string,
	): Promise<ParsedOrganization>;
	acceptInvitation(code: string): Promise<ParsedOrganization>;
	createWorkspace(
		organization: string,
		name: string,
	): Promise<ParsedOrganization>;
	renameWorkspace(
		organization: string,
		workspace: string,
		name: string,
	): Promise<ParsedOrganization>;
	removeWorkspace(
		organization: string,
		workspace: string,
	): Promise<ParsedOrganization>;
	assignProject(
		organization: string,
		workspace: string,
		project: string,
	): Promise<ParsedOrganization>;
	unassignProject(
		organization: string,
		workspace: string,
		project: string,
		beforeUnassign?: () => Promise<void>,
	): Promise<ParsedOrganization>;
}

function unwritten(): never {
	throw new Error("the organization journal did not record the change");
}

const COMMIT_ATTEMPTS = 32;

function refuseTakenName(
	taken: readonly { readonly id: string; readonly name: string }[],
	name: string,
	self?: string,
): void {
	const folded = name.normalize("NFKC").toLowerCase();
	if (
		taken.some(
			(entry) =>
				entry.id !== self &&
				entry.name.normalize("NFKC").toLowerCase() === folded,
		)
	)
		throw new OrganizationError("name-taken", "that name is already in use");
}

function refuseLastOwner(
	organization: ParsedOrganization,
	principal: string,
): void {
	if (!hasOtherOwner(organization, principal))
		throw new OrganizationError(
			"last-owner",
			"an organization keeps at least one owner",
		);
}

const isMember = ({ members }: ParsedOrganization, principal: string) =>
	members.some((entry) => entry.principal === principal);

function withRole(
	held: ParsedOrganization,
	principal: string,
	role: Role,
): OrganizationFact | undefined {
	if (role !== "owner") refuseLastOwner(held, principal);
	return held.members.some(
		(entry) => entry.principal === principal && entry.role === role,
	)
		? undefined
		: {
				type: "organization.MemberSet",
				data: { organization: held.id, principal, role },
			};
}

function workspaceOf(organization: ParsedOrganization, id: string): Workspace {
	const workspace = organization.workspaces.find((entry) => entry.id === id);
	if (workspace === undefined)
		throw new OrganizationError("not-found", "workspace not found");
	return workspace;
}

export function openOrganizations(
	options: OrganizationsOptions,
): Organizations {
	const { store, newId, mayAssignProject, now = Date.now } = options;
	const { tenant } = options.member;
	const principal = parsePrincipal(options.member.principal);
	const stream = organizationStream(tenant);

	async function read() {
		const organizations = new Map<string, ParsedOrganization>();
		let expectedSeq = 0;
		for await (const event of store.read(stream)) {
			if (event.tenant !== tenant || event.seq !== expectedSeq + 1)
				throw unreadable();
			try {
				applyFact(organizations, parseFact(event));
			} catch (error) {
				throw error instanceof CueConstraintError ? unreadable() : error;
			}
			expectedSeq = event.seq;
		}
		return { organizations, expectedSeq };
	}

	const visible = (organizations: ReadonlyMap<string, ParsedOrganization>) =>
		[...organizations.values()].filter((organization) =>
			organizationPermits(organization, principal, "read"),
		);

	function authorized(
		organizations: ReadonlyMap<string, ParsedOrganization>,
		id: string,
		permission: OrganizationPermission,
	): ParsedOrganization {
		const organization = organizations.get(id);
		if (
			organization === undefined ||
			!organizationPermits(organization, principal, "read")
		)
			throw new OrganizationError("not-found", "organization not found");
		if (!organizationPermits(organization, principal, permission))
			throw new OrganizationError(
				"forbidden",
				"your role does not allow this change",
			);
		return organization;
	}

	async function commit(
		decide: (
			organizations: ReadonlyMap<string, ParsedOrganization>,
		) => OrganizationFact | ParsedOrganization,
		beforeDecide?: () => Promise<void>,
	): Promise<ParsedOrganization> {
		for (let attempt = 1; ; attempt += 1) {
			const { organizations, expectedSeq } = await read();
			if (beforeDecide) await beforeDecide();
			const decided = decide(organizations);
			if (!("type" in decided)) return decided;
			const { type, data } = parseFact(decided);
			try {
				const { appended } = await store.append(stream, [{ type, data }], {
					expectedSeq,
					tenant,
					actor: { kind: "user", id: principal },
				});
				const stored = parseFact(appended[0] ?? unwritten());
				if (!isDeepStrictEqual(stored.data, data))
					throw new OrganizationError(
						"person-erased",
						"that person's data was erased, so they cannot be a member",
					);
				return applyFact(organizations, stored);
			} catch (error) {
				if (!(error instanceof Error) || !isOptimisticConflict(error))
					throw error;
				if (attempt === COMMIT_ATTEMPTS)
					throw new OrganizationError(
						"busy",
						"too many changes at once, so nothing was saved",
					);
			}
		}
	}

	const change = (
		id: string,
		permission: OrganizationPermission,
		decide: (
			organization: ParsedOrganization,
			organizations: ReadonlyMap<string, ParsedOrganization>,
		) => OrganizationFact | undefined,
	) =>
		commit((organizations) => {
			const organization = authorized(organizations, id, permission);
			return decide(organization, organizations) ?? organization;
		});

	return {
		async list() {
			return visible((await read()).organizations);
		},
		async get(id, permission = "read") {
			return authorized((await read()).organizations, id, permission);
		},
		create(name) {
			const organization = newId();
			return commit((organizations) => {
				refuseTakenName(visible(organizations), name);
				return {
					type: "organization.Created",
					data: { organization, name, owner: principal },
				};
			});
		},
		rename: (organization, name) =>
			change(organization, "administer", (held, organizations) => {
				refuseTakenName(visible(organizations), name, organization);
				return held.name === name
					? undefined
					: { type: "organization.Renamed", data: { organization, name } };
			}),
		setMember: (organization, member, role) =>
			change(organization, "administer", (held) =>
				withRole(held, member, role),
			),
		changeRole: (organization, member, role) =>
			change(organization, "administer", (held) => {
				if (!isMember(held, member))
					throw new MembershipError(
						"not-a-member",
						"that person is not a member",
					);
				return withRole(held, member, role);
			}),
		removeMember: (organization, member) =>
			change(organization, "administer", (held) => {
				if (!isMember(held, member)) return undefined;
				refuseLastOwner(held, member);
				return {
					type: "organization.MemberRemoved",
					data: { organization, principal: member },
				};
			}),
		async invite(organization, role) {
			const code = randomBytes(32).toString("base64url");
			const invitation: Invitation = {
				id: newId(),
				role,
				codeDigest: invitationDigest(code),
				inviter: principal,
				expiresAtMs: now() + INVITATION_LIFETIME_MS,
			};
			await change(organization, "administer", () => ({
				type: "organization.MemberInvited",
				data: { organization, invitation },
			}));
			return { invitation, code };
		},
		cancelInvitation: (organization, invitation) =>
			change(organization, "administer", ({ invitations }) =>
				invitations.some(({ id }) => id === invitation)
					? {
							type: "organization.InvitationCancelled",
							data: { organization, invitation },
						}
					: undefined,
			),
		acceptInvitation(code) {
			const digest = invitationDigest(code);
			return commit((organizations) => {
				for (const organization of organizations.values()) {
					const invitation = pendingInvitations(organization, now()).find(
						({ codeDigest }) => codeDigest === digest,
					);
					if (invitation === undefined) continue;
					if (isMember(organization, principal))
						throw new MembershipError(
							"already-a-member",
							"you are already a member of that organization",
						);
					return {
						type: "organization.InvitationAccepted",
						data: {
							organization: organization.id,
							invitation: invitation.id,
							principal,
						},
					};
				}
				throw new MembershipError(
					"invitation-unavailable",
					"that invitation cannot be used",
				);
			});
		},
		createWorkspace(organization, name) {
			const workspace = newId();
			return change(organization, "configure", (held) => {
				refuseTakenName(held.workspaces, name);
				return {
					type: "organization.WorkspaceCreated",
					data: { organization, workspace, name },
				};
			});
		},
		renameWorkspace: (organization, workspace, name) =>
			change(organization, "configure", (held) => {
				const current = workspaceOf(held, workspace);
				refuseTakenName(held.workspaces, name, workspace);
				return current.name === name
					? undefined
					: {
							type: "organization.WorkspaceRenamed",
							data: { organization, workspace, name },
						};
			}),
		removeWorkspace: (organization, workspace) =>
			change(organization, "configure", (held) => {
				if (workspaceOf(held, workspace).projects.length > 0)
					throw new OrganizationError(
						"workspace-in-use",
						"remove the workspace's projects first",
					);
				return {
					type: "organization.WorkspaceRemoved",
					data: { organization, workspace },
				};
			}),
		async assignProject(organization, workspace, project) {
			const permitted = await mayAssignProject(project);
			return change(organization, "configure", (held, organizations) => {
				if (workspaceOf(held, workspace).projects.includes(project))
					return undefined;
				const taken = [...organizations.values()].some(
					(entry) =>
						entry.members.some((member) => !isErased(member.principal)) &&
						entry.workspaces.some(({ projects }) => projects.includes(project)),
				);
				if (!permitted || taken)
					throw new OrganizationError(
						"project-unavailable",
						"that project cannot be added to this workspace",
					);
				return {
					type: "organization.ProjectAssigned",
					data: { organization, workspace, project },
				};
			});
		},
		unassignProject: (organization, workspace, project, beforeUnassign) =>
			commit((organizations) => {
				const held = authorized(organizations, organization, "configure");
				if (!workspaceOf(held, workspace).projects.includes(project))
					return held;
				return {
					type: "organization.ProjectUnassigned",
					data: { organization, workspace, project },
				};
			}, beforeUnassign),
	};
}
