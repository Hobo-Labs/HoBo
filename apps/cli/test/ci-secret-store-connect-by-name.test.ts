import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	readSecretStoreBinding,
	SECRET_STORE_BINDING_ENTRY,
} from "@hobo/secrets-claim-adapters";
import { InfisicalError } from "@hobo/secrets-infisical";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RELAY_DEPLOY_TOKEN_REF } from "../src/ci-relay-deploy-credential.js";
import {
	ownerSecretStoreBindingStore,
	runCiSecretStore,
} from "../src/ci-secret-store.js";
import {
	OWNER_STORE_BINDING,
	ownerStoreEntries,
	ownerStoreStandIn,
} from "./support/owner-store-stand-in.js";

const stored = () =>
	readSecretStoreBinding(
		readFileSync(path.join(cwd, OWNER_STORE_BINDING), "utf8"),
	);

type Fetch = typeof fetch;

const ORG = "org-owner";
const SESSION = [
	Buffer.from(JSON.stringify({ alg: "HS256" })).toString("base64url"),
	Buffer.from(JSON.stringify({ organizationId: ORG })).toString("base64url"),
	"c2lnbmF0dXJl",
].join(".");
const GITHUB_TOKEN = "synthetic-installation-token";
const VERCEL_TOKEN = "synthetic-vercel-token";
const TEAM = "team_000000000000000000000000";

let cwd: string;
beforeEach(() => {
	cwd = mkdtempSync(path.join(tmpdir(), "hobo-connect-by-name-"));
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

interface Organization {
	projects: { id: string; name: string; description?: string }[];
	identities: {
		id: string;
		name: string;
		metadata?: { key: string; value: string }[];
	}[];
}

const MARK = [{ key: "managed-by", value: "hobo" }];

function world(
	organization: Organization,
	trusted = new Set(organization.identities.map(({ id }) => id)),
) {
	const calls: string[] = [];
	const created: string[] = [];
	const projectIdentities: Organization["identities"] = [];
	const answer: Fetch = async (request, init) => {
		const url = new URL(String(request));
		const method = init?.method ?? "GET";
		calls.push(`${method} ${url.host}${url.pathname}`);
		const auth = new Headers(init?.headers).get("authorization");
		if (url.host === "api.github.com") {
			if (auth !== `Bearer ${GITHUB_TOKEN}`)
				return Response.json({}, { status: 401 });
			if (url.pathname === "/repos/Hobo-Labs/HoBo")
				return Response.json({
					id: 1274791462,
					name: "HoBo",
					owner: { login: "Hobo-Labs", id: 344805935 },
				});
			if (url.pathname.endsWith("/actions/oidc/customization/sub"))
				return Response.json({
					use_default: true,
					use_immutable_subject: true,
					sub_claim_prefix: "repo:Hobo-Labs@344805935/HoBo@1274791462",
				});
		}
		if (url.host === "api.vercel.com") {
			if (auth !== `Bearer ${VERCEL_TOKEN}`)
				return Response.json({}, { status: 403 });
			if (url.pathname === "/v2/teams")
				return Response.json({
					teams: [{ id: TEAM }, { id: "team_111111111111111111111111" }],
				});
			if (url.pathname === "/v9/projects/hobo-ci")
				return Response.json(
					{},
					{ status: url.searchParams.get("teamId") === TEAM ? 200 : 404 },
				);
		}
		if (url.host === "app.infisical.com") {
			if (auth !== `Bearer ${SESSION}`)
				return Response.json({}, { status: 401 });
			if (method === "GET" && url.pathname === "/api/v1/projects")
				return Response.json({ projects: organization.projects });
			if (
				method === "GET" &&
				url.pathname === `/api/v2/organizations/${ORG}/identity-memberships`
			)
				return Response.json({
					identityMemberships: organization.identities
						.filter((identity) =>
							identity.name.includes(url.searchParams.get("search") ?? ""),
						)
						.map(({ id, name }) => ({ identity: { id, name } })),
				});
			const member = organization.identities.find(
				({ id }) => url.pathname === `/api/v1/identities/${id}`,
			);
			if (method === "GET" && member !== undefined)
				return Response.json({
					identity: {
						identity: { id: member.id, name: member.name },
						metadata: member.metadata ?? [],
					},
				});
			const projectMember = projectIdentities.find(({ id }) =>
				url.pathname.endsWith(`/identities/${id}`),
			);
			if (
				method === "GET" &&
				url.pathname.startsWith("/api/v1/projects/") &&
				projectMember !== undefined
			)
				return Response.json({
					identity: {
						...projectMember,
						projectId: "proj-deploy-made",
						metadata: projectMember.metadata ?? [],
					},
				});
			if (method === "POST" && url.pathname === "/api/v1/projects") {
				const project = {
					id: "proj-deploy-made",
					name: "hobo-ci-deploy",
					description: JSON.parse(String(init?.body)).projectDescription,
				};
				organization.projects.push(project);
				created.push("project hobo-ci-deploy");
				return Response.json({ project: { id: project.id } });
			}
			if (
				method === "POST" &&
				url.pathname === "/api/v1/projects/proj-deploy-made/identities"
			) {
				created.push("identity hobo-ci-deploy-reader");
				projectIdentities.push({
					id: "reader-made",
					name: "hobo-ci-deploy-reader",
					metadata: JSON.parse(String(init?.body)).metadata,
				});
				return Response.json({ identity: { id: "reader-made" } });
			}
			if (
				method === "GET" &&
				/^\/api\/v1\/projects\/[^/]+\/memberships\/identities$/u.test(
					url.pathname,
				)
			)
				return Response.json({
					identityMemberships: projectIdentities.map(({ id, name }) => ({
						identityId: id,
						identity: { id, name, projectId: "proj-deploy-made" },
					})),
				});
			if (url.pathname.startsWith("/api/v1/auth/oidc-auth/identities/")) {
				const identityId = url.pathname.split("/").at(-1) ?? "";
				if (trusted.has(identityId) === (method === "POST"))
					return Response.json({}, { status: 400 });
				if (method === "GET") return Response.json({});
				trusted.add(identityId);
				created.push(`${method} trust ${identityId}`);
				return Response.json({ identityOidcAuth: { id: "oidc", identityId } });
			}
		}
		return Response.json({}, { status: 404 });
	};
	const interrupted = (at: number, when: "before" | "after"): Fetch => {
		let writes = 0;
		return async (request, init) => {
			const isWrite =
				new URL(String(request)).host === "app.infisical.com" &&
				init?.method === "POST";
			const stops = isWrite && writes++ === at;
			if (stops && when === "before") throw new Error("connection reset");
			const response = await answer(request, init);
			if (stops) throw new Error("response lost");
			return response;
		};
	};
	return { fetch: answer, interrupted, calls, created };
}

const credentials = {
	async resolve(ref: string) {
		if (ref === "github-app://Hobo-Labs/HoBo") return { token: GITHUB_TOKEN };
		if (ref === RELAY_DEPLOY_TOKEN_REF) return { token: VERCEL_TOKEN };
		throw new Error(`no ${ref}`);
	},
};

function connect(
	fetch: Fetch,
	signIns: { count: number },
	ids: Readonly<Record<string, string>> = {},
	bindingStore = ownerStoreStandIn(cwd),
) {
	return runCiSecretStore({
		subcommand: "connect",
		cwd,
		values: { repo: "Hobo-Labs/HoBo", ...ids },
		env: {},
		now: () => 1_700_000_000_000,
		bindingStore,
		credentials,
		fetch,
		ownerInfisicalSession: async () => {
			signIns.count += 1;
			return { ok: true, session: SESSION };
		},
	});
}

const FULL: Organization = {
	projects: [
		{ id: "proj-other", name: "Example Project" },
		{
			id: "proj-runtime",
			name: "hobo-ci",
			description: "Relay secrets. managed-by=hobo",
		},
		{
			id: "proj-deploy",
			name: "hobo-ci-deploy",
			description: "managed-by=hobo",
		},
	],
	identities: [
		{ id: "relay-identity", name: "hobo-ci-relay", metadata: MARK },
		{ id: "deploy-identity", name: "hobo-ci-writer", metadata: MARK },
		{
			id: "reader-identity",
			name: "hobo-ci-deploy-reader",
			metadata: MARK,
		},
	],
};

function unmark(organization: Organization, name: string): string {
	const project = organization.projects.find((p) => p.name === name);
	if (project !== undefined) {
		delete project.description;
		return project.id;
	}
	const identity = organization.identities.find((i) => i.name === name);
	if (identity === undefined) throw new Error(`no ${name} in the fixture`);
	delete identity.metadata;
	return identity.id;
}

describe("hobo ci secret-store connect finds the relay's layout by name", () => {
	it("writes the binding from the names alone, signing the owner in once and showing no id", async () => {
		const signIns = { count: 0 };
		const { fetch, created } = world(structuredClone(FULL));
		const result = await connect(fetch, signIns);
		expect(result).toMatchObject({
			ok: true,
			code: "HOBO_CI_SECRET_STORE_CONNECTED",
		});
		expect(signIns.count).toBe(1);
		const binding = stored();
		expect(binding).toMatchObject({
			projectId: "proj-runtime",
			deployProjectId: "proj-deploy",
			relayIdentityId: "relay-identity",
			deployIdentityId: "deploy-identity",
			deployCredentialIdentityId: "reader-identity",
			vercelTeamId: TEAM,
		});
		expect(created).toEqual([
			"PATCH trust reader-identity",
			"PATCH trust deploy-identity",
		]);
		expect(JSON.stringify(result)).not.toMatch(
			/proj-runtime|proj-deploy|relay-identity|deploy-identity|reader-identity|team_0/u,
		);
	});

	it("creates the deploy project and its read-only reader when the organization lacks them", async () => {
		const { fetch, created } = world({
			projects: FULL.projects.filter((p) => p.name !== "hobo-ci-deploy"),
			identities: FULL.identities.filter(
				(i) => i.name !== "hobo-ci-deploy-reader",
			),
		});
		const result = await connect(fetch, { count: 0 });
		expect(result).toMatchObject({ ok: true });
		expect(created).toEqual([
			"project hobo-ci-deploy",
			"identity hobo-ci-deploy-reader",
			"POST trust reader-made",
			"PATCH trust reader-made",
			"PATCH trust deploy-identity",
		]);
		expect(stored()).toMatchObject({
			deployProjectId: "proj-deploy-made",
			deployCredentialIdentityId: "reader-made",
		});
	});

	it.each(
		[0, 1, 2].flatMap((step) => [
			[step, "before"] as const,
			[step, "after"] as const,
		]),
	)(
		"finishes the reader when write %i stopped %s it took effect",
		async (step, when) => {
			const { fetch, interrupted, created } = world({
				projects: FULL.projects.filter((p) => p.name !== "hobo-ci-deploy"),
				identities: FULL.identities.filter(
					(i) => i.name !== "hobo-ci-deploy-reader",
				),
			});
			expect(
				await connect(interrupted(step, when), { count: 0 }),
			).toMatchObject({ ok: false });
			expect(await connect(fetch, { count: 0 })).toMatchObject({ ok: true });
			expect(created).toEqual([
				"project hobo-ci-deploy",
				"identity hobo-ci-deploy-reader",
				"POST trust reader-made",
				"PATCH trust reader-made",
				"PATCH trust deploy-identity",
			]);
		},
	);

	it.each([
		{ foreign: "hobo-ci", option: "project-id" },
		{ foreign: "hobo-ci-deploy", option: "deploy-project-id" },
		{ foreign: "hobo-ci-relay", option: "relay-identity-id" },
		{ foreign: "hobo-ci-writer", option: "deploy-identity-id" },
		{
			foreign: "hobo-ci-deploy-reader",
			option: "deploy-credential-identity-id",
		},
	])(
		"records and changes nothing when the owner's own $foreign has that name, until its id is passed as --$option",
		async ({ foreign, option }) => {
			const organization = structuredClone(FULL);
			const id = unmark(organization, foreign);
			const { fetch, created } = world(organization);
			const refused = await connect(fetch, { count: 0 });
			expect(refused).toMatchObject({
				ok: false,
				code: "HOBO_CI_SECRET_STORE_OWNERSHIP_UNPROVEN",
			});
			expect(refused.message).toContain(foreign);
			expect(refused.message).toContain("managed-by=hobo");
			expect(refused.message).toContain(`--${option}`);
			expect(created).toEqual([]);
			expect(existsSync(path.join(cwd, OWNER_STORE_BINDING))).toBe(false);

			expect(
				await connect(fetch, { count: 0 }, { [option]: id }),
			).toMatchObject({ ok: true });
			expect(created).toHaveLength(2);
		},
	);

	it("names every project and identity it cannot tell HoBo made in one refusal", async () => {
		const organization = structuredClone(FULL);
		const unmarked = ["hobo-ci-deploy", "hobo-ci-relay", "hobo-ci-writer"];
		const ids = unmarked.map((name) => unmark(organization, name));
		const { fetch, created } = world(organization);
		const refused = await connect(fetch, { count: 0 });
		for (const id of ids) expect(refused.message).toContain(id);
		expect(created).toEqual([]);
	});

	it("names the identity Infisical refused to show", async () => {
		const { fetch, created } = world(structuredClone(FULL));
		const refused = await connect(
			async (request, init) =>
				String(request).endsWith("/identities/deploy-identity")
					? Response.json({}, { status: 403 })
					: fetch(request, init),
			{ count: 0 },
		);
		expect(refused).toMatchObject({
			ok: false,
			code: "HOBO_CI_SECRET_STORE_API",
		});
		expect(refused.message).toContain("hobo-ci-writer");
		expect(refused.message).not.toContain("hobo-ci-deploy-reader");
		expect(created).toEqual([]);
	});

	it.each([
		{ reader: "found by name", ids: {} },
		{ reader: "missing", ids: {} },
		{
			reader: "named by the owner",
			ids: {
				"deploy-project-id": "proj-deploy",
				"deploy-credential-identity-id": "reader-identity",
			},
		},
	])(
		"leaves every trust alone when the coordinates entry is not HoBo's and the reader is $reader",
		async ({ reader, ids }) => {
			const organization = structuredClone(FULL);
			if (reader === "missing") organization.identities.pop();
			const { fetch, created } = world(organization);
			const refused = await connect(
				fetch,
				{ count: 0 },
				ids,
				ownerSecretStoreBindingStore({
					...ownerStoreEntries(cwd),
					async proveWritable(names) {
						throw new InfisicalError("update secret", "ownership-unproven", {
							detail: `${names.join(", ")} is not HoBo's`,
						});
					},
				}),
			);
			expect(refused).toMatchObject({
				ok: false,
				code: "HOBO_CI_SECRET_STORE_OWNERSHIP_UNPROVEN",
			});
			expect(refused.message).toContain(SECRET_STORE_BINDING_ENTRY);
			expect(created).toEqual([]);
		},
	);

	it("repairs the trust without rewriting coordinates that did not change", async () => {
		const { fetch, created } = world(structuredClone(FULL));
		await connect(fetch, { count: 0 });
		const write = vi.fn();
		const repaired = await connect(
			fetch,
			{ count: 0 },
			{},
			{
				...ownerStoreStandIn(cwd),
				proveWritable: write,
				write,
			},
		);
		expect(repaired).toMatchObject({ ok: true });
		expect(write).not.toHaveBeenCalled();
		expect(created).toHaveLength(4);
	});

	it("names what it could not find instead of making the relay's or the writer's identity", async () => {
		const { fetch, created } = world({
			projects: FULL.projects,
			identities: FULL.identities.filter((i) => i.name !== "hobo-ci-relay"),
		});
		const result = await connect(fetch, { count: 0 });
		expect(result).toMatchObject({
			ok: false,
			code: "HOBO_CI_SECRET_STORE_LAYOUT_MISSING",
		});
		expect(result.message).toContain("hobo-ci-relay");
		expect(created).toEqual([]);
	});

	it("refuses when the owner's sign-in does not complete, touching nothing", async () => {
		const { fetch, calls } = world(structuredClone(FULL));
		const result = await runCiSecretStore({
			subcommand: "connect",
			cwd,
			values: { repo: "Hobo-Labs/HoBo" },
			env: {},
			bindingStore: ownerStoreStandIn(cwd),
			credentials,
			fetch,
			ownerInfisicalSession: async () => ({
				ok: false,
				code: "HOBO_CI_INFISICAL_SIGN_IN",
				message: "Sign in to Infisical once.",
			}),
		});
		expect(result).toMatchObject({
			ok: false,
			code: "HOBO_CI_INFISICAL_SIGN_IN",
		});
		expect(calls.some((call) => call.includes("app.infisical.com"))).toBe(
			false,
		);
	});
});
