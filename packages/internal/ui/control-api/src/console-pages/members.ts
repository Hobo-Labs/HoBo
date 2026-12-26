import {
	hasOtherOwner,
	INVITATION_LIFETIME_MS,
	type InvitedRole,
	type IssuedInvitation,
	isErased,
	type Member,
	MembershipError,
	type MembershipErrorCode,
	type Organization,
	type Organizations,
	organizationPermits,
	pendingInvitations,
	type Role,
} from "@hobo/control-plane/organizations";
import {
	type ConsolePage,
	type ConsolePath,
	ConsoleRefusal,
	type ConsoleRequest,
	type ConsoleView,
} from "../console.js";
import type { ConsoleSession } from "../console-session.js";
import { type Markup, markup } from "../markup.js";
import { answered, LIST, organizationPath } from "./organizations.js";

const ROLES = {
	owner: "Owner: manages everything",
	operator: "Operator: edits workspaces",
	viewer: "Viewer: only reads",
} as const satisfies Record<Role, string>;
const INVITED_ROLES = ["viewer", "operator"] as const satisfies InvitedRole[];
const INVITATION_DAYS = INVITATION_LIFETIME_MS / 86_400_000;

const REFUSALS = {
	"not-a-member": [
		409,
		"That person is no longer a member, so their role was not changed.",
	],
	"already-a-member": [
		409,
		"You are already a member of that organization. The code was not used.",
	],
	"invitation-unavailable": [
		404,
		"That code does not work here. It may be mistyped, used, cancelled or expired, or belong to another account. Check the account at the top of the page, or ask for a new code.",
	],
} as const satisfies Record<
	MembershipErrorCode,
	readonly [ConsoleRefusal["status"], string]
>;

async function settled<T>(work: Promise<T>, back: ConsolePath): Promise<T> {
	try {
		return await answered(work, back);
	} catch (error) {
		if (!(error instanceof MembershipError)) throw error;
		const [status, message] = REFUSALS[error.code];
		throw new ConsoleRefusal(status, message, back);
	}
}

function given<Name extends string>(
	known: readonly Name[],
	form: URLSearchParams,
	back: ConsolePath,
): Name {
	const role = known.find((entry) => entry === form.get("role"));
	if (role === undefined)
		throw new ConsoleRefusal(400, "Choose one of the listed roles.", back);
	return role;
}

export const JOIN: ConsolePath = `${LIST}/join`;

export const membersPath = (organization: string): ConsolePath =>
	`${organizationPath(organization)}/members`;

const reference = (invitation: string) => invitation.slice(0, 8);

const moment = (at: number) => {
	const iso = new Date(at).toISOString();
	return markup`<time datetime="${iso}">${iso.slice(0, 16).replace("T", " ")} UTC</time>`;
};

const roleOptions = (roles: readonly Role[], held?: Role) =>
	roles.map((role) =>
		role === held
			? markup`<option value="${role}" selected>${ROLES[role]}</option>`
			: markup`<option value="${role}">${ROLES[role]}</option>`,
	);

function memberControls(
	organization: Organization,
	{ principal, role }: Member,
	{ form, session }: ConsoleRequest,
	invited: boolean,
): Markup {
	const path = membersPath(organization.id);
	const self = principal === session.principal;
	if (!hasOtherOwner(organization, principal))
		return markup`<p class="mute">The only owner. Make another member an owner before you change this.</p>`;
	const name = isErased(principal) ? "the erased person" : principal;
	const target = markup`<input type="hidden" name="principal" value="${principal}">`;
	const change = isErased(principal)
		? undefined
		: form(
				`${path}/role`,
				markup`${target}<label>Role of ${name}<select name="role">${roleOptions(["owner", "operator", "viewer"], role)}</select></label><button aria-label="${`Save role of ${name}`}">Save role</button>`,
				"row",
			);
	const consequence = self
		? "You lose access to this organization at once. Only an owner can bring you back."
		: "They lose access to this organization at once.";
	const codes = invited
		? markup` Cancel any open invitation below whose code they may have.`
		: undefined;
	return markup`${change}<details><summary aria-label="${`Remove ${name}`}">Remove</summary><p>${consequence}${codes}</p>${form(`${path}/remove`, markup`${target}<button class="danger" aria-label="${`Confirm removal of ${name}`}">Confirm removal</button>`)}</details>`;
}

function membersBody(
	organization: Organization,
	request: ConsoleRequest,
): Markup {
	const { id, name, members } = organization;
	const { principal: reader } = request.session;
	const path = membersPath(id);
	const administers = organizationPermits(organization, reader, "administer");
	const open = pendingInvitations(organization, Date.now());
	const people = members.map((member) => {
		const { principal, role } = member;
		const controls = administers
			? memberControls(organization, member, request, open.length > 0)
			: undefined;
		return markup`<li><h2>${isErased(principal) ? "Erased person" : principal}${principal === reader ? " (you)" : undefined}</h2><p class="mute">${role}</p>${controls}</li>`;
	});
	const back = markup`<p><a href="${organizationPath(id)}">${name}</a></p>`;
	const list = markup`<ul class="list">${people}</ul>`;
	if (!administers)
		return markup`${back}${list}<p>Ask an owner to change who is a member.</p>`;
	const pending = open.map(
		({ id: invitation, role, inviter, expiresAtMs }) =>
			markup`<li><h3>${reference(invitation)}: ${role}</h3><small>Made by ${inviter}. Works until ${moment(expiresAtMs)}.</small>${request.form(`${path}/invitations/cancel`, markup`<input type="hidden" name="invitation" value="${invitation}"><button aria-label="${`Cancel invitation ${reference(invitation)}`}">Cancel</button>`)}</li>`,
	);
	const waiting =
		pending.length > 0
			? markup`<ul class="list">${pending}</ul>`
			: markup`<p>No open invitations.</p>`;
	const invite = request.form(
		`${path}/invitations`,
		markup`<label>Role of the new member<select name="role">${roleOptions(INVITED_ROLES)}</select></label><button>Create invitation code</button>`,
		"row",
	);
	return markup`${back}${list}<section aria-labelledby="invitations"><h2 id="invitations">Invitations</h2><p>Create a code and give it to one person yourself. HoBo sends nothing. The person must already be able to sign in to the account ${request.session.tenant}. A code works once, for ${INVITATION_DAYS} days.</p>${waiting}${invite}</section>`;
}

function handover(
	organization: Organization,
	{ invitation, code }: IssuedInvitation,
	{ origin, session }: ConsoleRequest,
): ConsoleView {
	return {
		title: "Invitation code",
		body: markup`<p class="alert" role="status">Copy this code now. It is not shown again.</p><p><code>${code}</code></p><section aria-labelledby="steps"><h2 id="steps">Give it to one person</h2><p>Whoever has the code can use it, so send it privately. Tell them to:</p><ol><li>Open ${origin}${LIST} and sign in.</li><li>Choose the account ${session.tenant}, if they have more than one.</li><li>Select “Join with an invitation code” and enter the code.</li></ol><p>They join ${organization.name} as ${invitation.role}. The code works once, until ${moment(invitation.expiresAtMs)}. To cancel it, find invitation ${reference(invitation.id)} on the members page.</p></section><p><a class="primary" href="${membersPath(organization.id)}">Back to members</a></p>`,
	};
}

export function memberPages(
	open: (session: ConsoleSession) => Organizations,
): readonly ConsolePage[] {
	const one: ConsolePath = `${LIST}/:organization/members`;
	const changing = (
		path: ConsolePath,
		change: (
			held: Organizations,
			organization: string,
			form: URLSearchParams,
			request: ConsoleRequest,
		) => Promise<ConsolePath>,
	): ConsolePage => ({
		path,
		async post(request, form) {
			const organization = request.param("organization");
			return {
				redirect: await settled(
					change(open(request.session), organization, form, request),
					membersPath(organization),
				),
			};
		},
	});

	return [
		{
			path: one,
			async get(request) {
				const organization = await answered(
					open(request.session).get(request.param("organization")),
					LIST,
				);
				return {
					title: "Members",
					body: membersBody(organization, request),
				};
			},
		},
		changing(`${one}/role`, async (held, organization, form, request) => {
			const page = membersPath(organization);
			const principal = form.get("principal") ?? "";
			const role = given(["owner", "operator", "viewer"], form, page);
			await held.changeRole(organization, principal, role);
			return request.session.principal === principal
				? organizationPath(organization)
				: page;
		}),
		changing(`${one}/remove`, async (held, organization, form, request) => {
			const principal = form.get("principal") ?? "";
			await held.removeMember(organization, principal);
			return request.session.principal === principal
				? LIST
				: membersPath(organization);
		}),
		{
			path: `${one}/invitations`,
			async post(request, form) {
				const id = request.param("organization");
				const page = membersPath(id);
				const held = open(request.session);
				const organization = await answered(held.get(id, "administer"), page);
				const role = given(INVITED_ROLES, form, page);
				return handover(
					organization,
					await answered(held.invite(id, role), page),
					request,
				);
			},
		},
		changing(`${one}/invitations/cancel`, async (held, organization, form) => {
			await held.cancelInvitation(organization, form.get("invitation") ?? "");
			return membersPath(organization);
		}),
		{
			path: JOIN,
			get: async ({ form, session }) => ({
				title: "Join an organization",
				body: markup`<p><a href="${LIST}">All organizations</a></p><p>Enter the code that an owner gave you. You join as ${session.principal} in the account ${session.tenant}.</p>${form(JOIN, markup`<label>Invitation code<input name="code" required maxlength="100" autocomplete="off" autocapitalize="off" spellcheck="false"></label><button class="primary">Join</button>`, "row")}`,
			}),
			async post({ session }, form) {
				const code = (form.get("code") ?? "").trim();
				const { id } = await settled(
					open(session).acceptInvitation(code),
					JOIN,
				);
				return { redirect: organizationPath(id) };
			},
		},
	];
}
