import {
	createInfisicalAdmin,
	HOBO_MARK_TEXT,
	InfisicalError,
	type InfisicalOidcTrust,
	type OwnedIdentity,
} from "@hobo/secrets-infisical";
import { z } from "zod";

// public-contract: the names connect finds the relay's Infisical layout by.
export const RELAY_LAYOUT_NAMES = Object.freeze({
	project: "hobo-ci",
	deployProject: "hobo-ci-deploy",
	relayIdentity: "hobo-ci-relay",
	writerIdentity: "hobo-ci-writer",
	readerIdentity: "hobo-ci-deploy-reader",
} as const);

// public-contract: the Vercel project whose team the relay is deployed to.
export const RELAY_VERCEL_PROJECT = "hobo-ci";

export type RelayLayoutIds = Readonly<{
	projectId?: string;
	projectMarked?: boolean;
	deployProjectId?: string;
	deployProjectMarked?: boolean;
	relayIdentityId?: string;
	deployIdentityId?: string;
	deployCredentialIdentityId?: string;
}>;

export class RelayLayoutRefusal extends Error {
	readonly code: string;
	constructor(code: string, message: string) {
		super(message);
		this.code = code;
	}
}

const projectList = z.object({
	projects: z.array(
		z.object({
			id: z.string().min(1),
			name: z.string(),
			slug: z.string().optional(),
			description: z.string().nullish(),
		}),
	),
});
const identityList = z.object({
	identityMemberships: z.array(
		z.object({
			identity: z.object({ id: z.string().min(1), name: z.string() }),
		}),
	),
});
const jwtPayload = z.object({ organizationId: z.string().min(1) });
const teamList = z.object({
	teams: z.array(z.object({ id: z.string().regex(/^team_[A-Za-z0-9]+$/u) })),
});

function organizationOf(session: string): string {
	const payload = session.split(".")[1];
	const parsed =
		payload === undefined
			? undefined
			: jwtPayload.safeParse(
					JSON.parse(Buffer.from(payload, "base64url").toString("utf8")),
				);
	if (parsed?.success !== true)
		throw new RelayLayoutRefusal(
			"HOBO_CI_SECRET_STORE_SIGN_IN",
			"The Infisical sign-in names no organization; sign in to Infisical again.",
		);
	return parsed.data.organizationId;
}

type Call = <T>(what: string, schema: z.ZodType<T>, path: string) => Promise<T>;

function infisicalCall(
	site: string,
	session: string,
	send: typeof fetch,
): Call {
	return async (what, schema, path) => {
		let response: Response;
		try {
			response = await send(`${site}${path}`, {
				headers: {
					authorization: `Bearer ${session}`,
					accept: "application/json",
				},
				redirect: "error",
			});
		} catch {
			throw new RelayLayoutRefusal(
				"HOBO_CI_SECRET_STORE_UNREACHABLE",
				`Infisical could not be reached while ${what}.`,
			);
		}
		if (!response.ok)
			throw new RelayLayoutRefusal(
				response.status === 401
					? "HOBO_CI_SECRET_STORE_SIGN_IN"
					: "HOBO_CI_SECRET_STORE_API",
				`Infisical refused ${what} (HTTP ${response.status}).`,
			);
		const parsed = schema.safeParse(
			await response.json().catch(() => undefined),
		);
		if (!parsed.success)
			throw new RelayLayoutRefusal(
				"HOBO_CI_SECRET_STORE_API",
				`Infisical answered ${what} with something HoBo does not read.`,
			);
		return parsed.data;
	};
}

function uniqueByName<T extends { readonly name: string }>(
	found: readonly T[],
	name: string,
): T | undefined {
	const named = found.filter((item) => item.name === name);
	if (named.length > 1)
		throw new RelayLayoutRefusal(
			"HOBO_CI_SECRET_STORE_AMBIGUOUS",
			`Your Infisical organization has more than one ${name}; keep one and run again.`,
		);
	return named[0];
}

export async function findRelayLayout(input: {
	readonly siteUrl: string;
	readonly session: string;
	readonly fetch?: typeof fetch;
}): Promise<RelayLayoutIds> {
	const call = infisicalCall(
		input.siteUrl,
		input.session,
		input.fetch ?? fetch,
	);
	const organizationId = organizationOf(input.session);
	const { projects } = await call(
		"listing the Secrets Management projects",
		projectList,
		"/api/v1/projects?type=secret-manager",
	);
	const identity = async (name: string) =>
		uniqueByName(
			(
				await call(
					`finding the ${name} identity`,
					identityList,
					`/api/v2/organizations/${encodeURIComponent(organizationId)}/identity-memberships?search=${encodeURIComponent(name)}`,
				)
			).identityMemberships.map((membership) => membership.identity),
			name,
		)?.id;
	const project = (name: string) =>
		uniqueByName(
			projects.map((candidate) => ({
				id: candidate.id,
				marked: (candidate.description ?? "")
					.split(/\s+/u)
					.includes(HOBO_MARK_TEXT),
				name:
					candidate.name === name || candidate.slug === name
						? name
						: candidate.name,
			})),
			name,
		);
	const relayProject = project(RELAY_LAYOUT_NAMES.project);
	const deployProject = project(RELAY_LAYOUT_NAMES.deployProject);
	const ids = {
		projectId: relayProject?.id,
		projectMarked: relayProject?.marked,
		deployProjectId: deployProject?.id,
		deployProjectMarked: deployProject?.marked,
		relayIdentityId: await identity(RELAY_LAYOUT_NAMES.relayIdentity),
		deployIdentityId: await identity(RELAY_LAYOUT_NAMES.writerIdentity),
		deployCredentialIdentityId: await identity(
			RELAY_LAYOUT_NAMES.readerIdentity,
		),
	};
	return Object.fromEntries(
		Object.entries(ids).filter(([, id]) => id !== undefined),
	);
}

type OwnerSession = Readonly<{
	siteUrl: string;
	session: string;
	fetch?: typeof fetch;
}>;

const adminOf = (owner: OwnerSession) =>
	createInfisicalAdmin({
		siteUrl: owner.siteUrl,
		accessToken: owner.session,
		...(owner.fetch !== undefined ? { fetch: owner.fetch } : undefined),
	});

const ownershipUnproven = (message: string) =>
	new RelayLayoutRefusal("HOBO_CI_SECRET_STORE_OWNERSHIP_UNPROVEN", message);

async function withOwnershipRefusal<T>(
	option: string,
	prove: () => Promise<T>,
): Promise<T> {
	try {
		return await prove();
	} catch (error) {
		if (error instanceof InfisicalError && error.code === "ownership-unproven")
			throw ownershipUnproven(
				`${error.message} Pass its id as ${option} to use it as it is.`,
			);
		throw error;
	}
}

export type FoundProject = Readonly<{
	id: string;
	name: string;
	option: "--project-id" | "--deploy-project-id";
	marked: boolean;
}>;

export type FoundIdentity = Readonly<{
	id: string;
	name: string;
	option:
		| "--relay-identity-id"
		| "--deploy-identity-id"
		| "--deploy-credential-identity-id";
}>;

const unmarkedProject = ({ id, name, option }: FoundProject) =>
	`Infisical already has a project ${name} (${id}) without ${HOBO_MARK_TEXT} in its description, so HoBo cannot tell it made it and left it unchanged. Add ${HOBO_MARK_TEXT} to its description to hand it over to HoBo, rename it and change its slug, or pass its id as ${option}.`;

export async function proveFoundLayout(
	input: OwnerSession &
		Readonly<{
			projects: readonly FoundProject[];
			identities: readonly FoundIdentity[];
		}>,
): Promise<ReadonlyMap<string, OwnedIdentity>> {
	const refusals = input.projects
		.filter((project) => !project.marked)
		.map(unmarkedProject);
	const proven = new Map<string, OwnedIdentity>();
	const admin = adminOf(input);
	for (const { id, name, option } of input.identities)
		try {
			proven.set(
				id,
				await withOwnershipRefusal(option, () =>
					admin.proveOrganizationIdentity(id),
				),
			);
		} catch (error) {
			if (error instanceof RelayLayoutRefusal) refusals.push(error.message);
			else if (error instanceof InfisicalError)
				throw new RelayLayoutRefusal(
					"HOBO_CI_SECRET_STORE_API",
					`Infisical refused reading the ${name} identity: ${error.message}`,
				);
			else throw error;
		}
	if (refusals.length > 0) throw ownershipUnproven(refusals.join(" "));
	return proven;
}

export async function ensureDeployReader(
	input: OwnerSession &
		Readonly<{
			deployProjectId: string | undefined;
			reader: OwnedIdentity | undefined;
			readerTrust: InfisicalOidcTrust;
		}>,
): Promise<
	Readonly<{
		deployProjectId: string;
		reader: OwnedIdentity;
		created: readonly string[];
	}>
> {
	const made: string[] = [];
	const admin = adminOf(input);
	let projectId = input.deployProjectId;
	if (projectId === undefined) {
		({ projectId } = await admin.createProject({
			name: RELAY_LAYOUT_NAMES.deployProject,
			slug: RELAY_LAYOUT_NAMES.deployProject,
		}));
		made.push(RELAY_LAYOUT_NAMES.deployProject);
	}
	const deployProjectId = projectId;
	let reader =
		input.reader ??
		(await withOwnershipRefusal("--deploy-credential-identity-id", () =>
			admin.findProjectIdentity({
				projectId: deployProjectId,
				name: RELAY_LAYOUT_NAMES.readerIdentity,
			}),
		));
	if (reader === undefined) {
		reader = (
			await admin.createProjectIdentity({
				projectId: deployProjectId,
				name: RELAY_LAYOUT_NAMES.readerIdentity,
				role: "viewer",
			})
		).identityId;
		made.push(RELAY_LAYOUT_NAMES.readerIdentity);
	}
	if (!(await admin.oidcAuthAttached(reader)))
		await admin.attachOidcAuth(reader, input.readerTrust);
	return { deployProjectId, reader, created: made };
}

export async function findRelayVercelTeam(input: {
	readonly token: string;
	readonly fetch?: typeof fetch;
}): Promise<string | undefined> {
	const send = input.fetch ?? fetch;
	const get = (path: string) =>
		send(`https://api.vercel.com${path}`, {
			headers: { authorization: `Bearer ${input.token}` },
			redirect: "error",
		});
	const teams = teamList.safeParse(
		await (await get("/v2/teams?limit=100")).json().catch(() => undefined),
	);
	if (!teams.success) return undefined;
	const holding: string[] = [];
	for (const team of teams.data.teams)
		if (
			(
				await get(
					`/v9/projects/${RELAY_VERCEL_PROJECT}?teamId=${encodeURIComponent(team.id)}`,
				)
			).ok
		)
			holding.push(team.id);
	return holding.length === 1 ? holding[0] : undefined;
}
